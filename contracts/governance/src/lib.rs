#![no_std]
//! Governance contract (Issue #660).
//!
//! A lightweight proposal + timelock + weighted-vote contract that becomes
//! the sole authorized caller for protocol-critical parameter changes
//! (fee config, registry/token whitelist) on both escrow contracts, replacing
//! raw `admin_caller == admin` checks for those specific parameters. Dispute
//! resolution and other operational admin functions stay out of scope and
//! keep using the existing single-admin path on the escrow contracts.
//!
//! Flow:
//!   propose -> vote (during voting_period_secs) -> queue (once quorum met)
//!   -> execute (after timelock_delay_secs has elapsed since queue) -> Executed
//!
//! `voting_period_secs` and `timelock_delay_secs` are configured once at
//! `initialize` (deploy time) and apply to every proposal.
//!
//! Execution is generic: a proposal carries a target contract address, a
//! function name, and pre-encoded args, so it can call
//! `production_escrow::set_fee_config`, `set_registry_contract`, or the
//! legacy `contracts/escrow` fee/token-whitelist setters once those contracts
//! are updated to accept this contract's address as `admin_caller`.
//!
//! ## Contract upgrades (Issue #757)
//!
//! `propose_upgrade` is a dedicated entrypoint (rather than requiring callers
//! to hand-encode `upgrade` args via the generic `propose`) that tags the
//! resulting proposal `ProposalKind::ContractUpgrade`. `queue`/`execute` use
//! `upgrade_timelock_delay_secs` instead of `timelock_delay_secs` for that
//! kind — deliberately longer, since a bad contract upgrade has materially
//! higher blast radius than a parameter change. Everything else (propose,
//! vote, quorum, queue mechanics) is shared, unmodified machinery — an
//! upgrade is not a second privileged pathway, just a different-shaped
//! proposal flowing through the same propose -> vote -> queue -> execute
//! pipeline. See `docs/CONTRACT_UPGRADES.md` for the full strategy,
//! including the pause/upgrade/migrate/unpause sequencing every target
//! contract's `upgrade` and `migrate` entrypoints are designed around.

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, Address, BytesN, Env,
    IntoVal, Symbol, Val, Vec,
};

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum GovernanceError {
    AlreadyInitialized = 1,
    NotInitialized = 2,

    NotVoter = 10,
    AlreadyVoted = 11,
    InvalidWeight = 12,
    /// Issue #1247: voter weights are frozen while any proposal can still
    /// accept votes, so an already-open proposal's tally can never be
    /// inflated by reassigning weight mid-vote.
    VoterWeightLocked = 13,

    ProposalNotFound = 20,
    VotingClosed = 21,
    VotingNotClosed = 22,
    QuorumNotMet = 23,
    NotQueued = 24,
    TimelockNotElapsed = 25,
    AlreadyExecuted = 26,
    AlreadyQueued = 27,
    ProposalCancelled = 28,

    InvalidConfig = 30,

    NotSelfGoverned = 40,
    AlreadyPaused = 41,
    NotPaused = 42,

    NotAdmin = 50,
}

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ProposalStatus {
    Voting,
    Queued,
    Executed,
    /// Voting period ended without reaching quorum; cannot be queued.
    Rejected,
    /// Proposal was cancelled during the timelock; cannot be executed.
    Cancelled,
}

/// Distinguishes an ordinary parameter-change proposal from a contract
/// upgrade (Issue #757). Only affects which timelock delay `execute` applies
/// — `ContractUpgrade` proposals use the longer `UpgradeTimelockDelaySecs`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ProposalKind {
    ParameterChange,
    ContractUpgrade,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Proposal {
    pub id: u64,
    pub proposer: Address,
    /// Escrow (or any) contract this proposal will call on execution.
    pub target_contract: Address,
    /// Function name to invoke on the target contract, e.g. "set_fee_config".
    pub function_name: Symbol,
    /// Pre-encoded arguments passed to the target function verbatim. The
    /// governance contract's own address is expected to be the first arg
    /// (the `admin_caller`/authorized-caller position) on both escrow
    /// contracts, so callee-side auth checks pass once wired.
    pub args: Vec<Val>,
    pub kind: ProposalKind,
    pub created_at: u64,
    pub voting_ends_at: u64,
    /// Set once the proposal is queued; execution allowed at queued_at + timelock.
    pub queued_at: u64,
    pub votes_for: u64,
    pub votes_against: u64,
    pub status: ProposalStatus,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Admin,
    VotingPeriodSecs,
    TimelockDelaySecs,
    /// Timelock applied to `ProposalKind::ContractUpgrade` proposals instead
    /// of `TimelockDelaySecs` (Issue #757). Deliberately longer, given the
    /// blast radius of a bad upgrade vs. an ordinary parameter change.
    UpgradeTimelockDelaySecs,
    QuorumWeight,
    /// Voting weight assigned to a given address. Zero/absent = not a voter.
    VoterWeight(Address),
    TotalWeight,
    ProposalCount,
    Proposal(u64),
    Vote(u64, Address),
    /// Address allowed to instantly `pause` this contract's own operations
    /// (Issue #757) without going through the full proposal flow. Set only
    /// via governance's own propose -> vote -> queue -> execute cycle
    /// (targeting this contract itself) — never by a raw admin call, so a
    /// compromised admin key can't hand emergency powers to itself.
    Guardian,
    Paused,
    SchemaVersion,
    /// Set of approved target contract addresses for cross-contract proposals (Issue #1566).
    ApprovedTargets,
    /// Number of proposals currently in `Voting` that have not been queued or
    /// rejected yet (Issue #1568 / #1629). Appended last so existing variants
    /// keep their encoding; an absent entry on deployed state reads as 0.
    ActiveVotingCount,
    /// Records that an upgrade reconciliation of ActiveVotingCount completed.
    /// Appended to preserve existing storage variant encodings.
    ActiveVotingMigrationComplete,
}

/// Current on-chain storage layout version. Bump when a stored `#[contracttype]`
/// gains/loses/reshapes a field, and extend `migrate` to translate existing
/// entries — see `docs/CONTRACT_UPGRADES.md`.
const CURRENT_SCHEMA_VERSION: u32 = 2;

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

fn t_governance() -> Symbol {
    symbol_short!("governnc")
}

const TTL_THRESHOLD: u32 = 1_000;
const TTL_EXTEND: u32 = 100_000;
const EVENT_SCHEMA_VERSION: u32 = 1;

const INSTANCE_TTL_THRESHOLD: u32 = 1_000;
const INSTANCE_TTL_EXTEND: u32 = 100_000;

// Issue #851: Enforce minimum timelock (24 hours).
const MIN_TIMELOCK_DELAY_SECS: u64 = 86400;

/// Issue #1631: maximum number of approved cross-contract proposal targets.
/// `validate_proposal_target` scans this list on every proposal, so bounding
/// it keeps proposal creation cost constant as the allowlist is edited.
pub const MAX_APPROVED_TARGETS: u32 = 20;

// Extend instance storage TTL to prevent archival (Issue #777).
fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_TTL_THRESHOLD, INSTANCE_TTL_EXTEND);
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

#[contract]
pub struct GovernanceContract;

#[contractimpl]
impl GovernanceContract {
    /// Initialize the governance contract. `voting_period_secs` and
    /// `timelock_delay_secs` are fixed for the contract's lifetime, per the
    /// acceptance criteria ("configurable at deploy time"). `quorum_weight`
    /// is the minimum total `votes_for` weight required to queue a proposal.
    pub fn initialize(
        env: Env,
        admin: Address,
        voting_period_secs: u64,
        timelock_delay_secs: u64,
        upgrade_timelock_delay_secs: u64,
        quorum_weight: u64,
    ) -> Result<(), GovernanceError> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(GovernanceError::AlreadyInitialized);
        }
        admin.require_auth();
        if voting_period_secs == 0 || quorum_weight == 0 {
            return Err(GovernanceError::InvalidConfig);
        }
        // Issue #851: Enforce minimum timelock (24 hours).
        if timelock_delay_secs < MIN_TIMELOCK_DELAY_SECS {
            return Err(GovernanceError::InvalidConfig);
        }
        // Upgrades must never be *faster* to execute than an ordinary
        // parameter change — the whole point is a wider safety margin.
        if upgrade_timelock_delay_secs < timelock_delay_secs {
            return Err(GovernanceError::InvalidConfig);
        }
        bump_instance(&env);
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::VotingPeriodSecs, &voting_period_secs);
        env.storage()
            .instance()
            .set(&DataKey::TimelockDelaySecs, &timelock_delay_secs);
        env.storage().instance().set(
            &DataKey::UpgradeTimelockDelaySecs,
            &upgrade_timelock_delay_secs,
        );
        env.storage()
            .instance()
            .set(&DataKey::QuorumWeight, &quorum_weight);
        env.storage().instance().set(&DataKey::TotalWeight, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::SchemaVersion, &CURRENT_SCHEMA_VERSION);
        env.storage()
            .instance()
            .set(&DataKey::ActiveVotingCount, &0u64);
        env.storage()
            .instance()
            .set(&DataKey::ActiveVotingMigrationComplete, &true);
        Ok(())
    }

    /// Admin assigns (or updates) a voter's weight. Setting weight to 0
    /// effectively revokes voting rights. This is the only privileged,
    /// single-key action left in the contract — assigning who gets to
    /// weight-vote is a bootstrapping concern, not a parameter change.
    ///
    /// Issue #1247: weights are frozen while any proposal can still accept
    /// votes. Otherwise weight already counted toward an open proposal could
    /// be revoked and re-assigned to a different voter, letting both votes
    /// count and pushing `votes_for + votes_against` above the proposal's
    /// eligible total. Freezing the whole voter table for the (bounded)
    /// voting window keeps the proposal's total-weight/quorum basis stable.
    pub fn set_voter_weight(
        env: Env,
        admin_caller: Address,
        voter: Address,
        weight: u64,
    ) -> Result<(), GovernanceError> {
        admin_caller.require_auth();
        let admin = read_admin(&env)?;
        if admin_caller != admin {
            return Err(GovernanceError::NotVoter);
        }
        if !active_voting_migration_ready(&env) {
            return Err(GovernanceError::VoterWeightLocked);
        }
        if any_proposal_accepting_votes(&env) {
            return Err(GovernanceError::VoterWeightLocked);
        }
        bump_instance(&env);

        let voter_clone = voter.clone();
        let key = DataKey::VoterWeight(voter);
        let prev: u64 = env.storage().instance().get(&key).unwrap_or(0);
        let total: u64 = env
            .storage()
            .instance()
            .get(&DataKey::TotalWeight)
            .unwrap_or(0);
        let new_total = total
            .checked_sub(prev)
            .and_then(|t| t.checked_add(weight))
            .ok_or(GovernanceError::InvalidWeight)?;

        let prev_weight = prev;
        env.storage().instance().set(&key, &weight);
        env.storage()
            .instance()
            .set(&DataKey::TotalWeight, &new_total);

        // Issue #1574: emit a versioned event so off-chain indexers can
        // reconstruct every voter-weight change. Emitted after the state
        // write succeeds to satisfy "event only after state change".
        env.events().publish(
            (t_governance(), symbol_short!("wt_set")),
            (
                EVENT_SCHEMA_VERSION,
                voter_clone,
                prev_weight,
                weight,
                new_total,
            ),
        );
        Ok(())
    }

    /// Any registered voter can propose a parameter change. The proposal
    /// targets `target_contract::function_name(args...)`.
    pub fn propose(
        env: Env,
        proposer: Address,
        target_contract: Address,
        function_name: Symbol,
        args: Vec<Val>,
    ) -> Result<u64, GovernanceError> {
        Self::create_proposal(
            &env,
            proposer,
            target_contract,
            function_name,
            args,
            ProposalKind::ParameterChange,
        )
    }

    /// Propose a governance-gated contract upgrade (Issue #757):
    /// `target_contract::upgrade(governance_address, new_wasm_hash)`. Tagged
    /// `ProposalKind::ContractUpgrade` so `execute` applies
    /// `upgrade_timelock_delay_secs` instead of the ordinary parameter-change
    /// delay. `target_contract` must implement an `upgrade(caller: Address,
    /// new_wasm_hash: BytesN<32>)` entrypoint gated the same way as this
    /// contract's own governed setters (admin-only bootstrap, this contract's
    /// address only once configured) — see `docs/CONTRACT_UPGRADES.md`.
    pub fn propose_upgrade(
        env: Env,
        proposer: Address,
        target_contract: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<u64, GovernanceError> {
        let func = Symbol::new(&env, "upgrade");
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(env.current_contract_address().into_val(&env));
        args.push_back(new_wasm_hash.into_val(&env));
        Self::create_proposal(
            &env,
            proposer,
            target_contract,
            func,
            args,
            ProposalKind::ContractUpgrade,
        )
    }

    fn create_proposal(
        env: &Env,
        proposer: Address,
        target_contract: Address,
        function_name: Symbol,
        args: Vec<Val>,
        kind: ProposalKind,
    ) -> Result<u64, GovernanceError> {
        proposer.require_auth();
        let weight = voter_weight(env, &proposer);
        if weight == 0 {
            return Err(GovernanceError::NotVoter);
        }
        bump_instance(env);

        // Security fix (Issue #754 audit): `kind` must never be trusted as a
        // caller-asserted label. The generic `propose()` entrypoint lets any
        // voter set `function_name` to literally "upgrade" while still
        // passing `ProposalKind::ParameterChange` (the only value `propose()`
        // ever supplies) — and `execute()` picks the timelock purely from
        // `proposal.kind`. Without this, that combination silently ran any
        // target contract's `upgrade(governance, new_wasm_hash)` after only
        // the short parameter-change timelock instead of the deliberately
        // longer `upgrade_timelock_delay_secs`, defeating the entire point of
        // Issue #757's "upgrades must never be faster than a parameter
        // change" guarantee — on *any* contract in the system, not just
        // governance itself. The actual function being invoked, not a
        // separately-settable tag, is the only thing that can safely
        // determine blast radius, so it's derived here rather than trusted
        // from the caller.
        let kind = if function_name == Symbol::new(env, "upgrade") {
            ProposalKind::ContractUpgrade
        } else {
            kind
        };

        // Issue #852: Validate target and function at proposal time.
        Self::validate_proposal_target(env, &target_contract, &function_name)?;

        let voting_period_secs: u64 = env
            .storage()
            .instance()
            .get(&DataKey::VotingPeriodSecs)
            .ok_or(GovernanceError::NotInitialized)?;

        let mut id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ProposalCount)
            .unwrap_or(0);
        id += 1;
        env.storage().instance().set(&DataKey::ProposalCount, &id);

        let now = env.ledger().timestamp();
        let proposal = Proposal {
            id,
            proposer: proposer.clone(),
            target_contract: target_contract.clone(),
            function_name: function_name.clone(),
            args,
            kind,
            created_at: now,
            voting_ends_at: now + voting_period_secs,
            queued_at: 0,
            votes_for: 0,
            votes_against: 0,
            status: ProposalStatus::Voting,
        };
        save_proposal(env, &proposal);
        increment_active_voting(env);

        env.events().publish(
            (t_governance(), symbol_short!("proposed")),
            (
                EVENT_SCHEMA_VERSION,
                id,
                proposer,
                target_contract,
                function_name,
            ),
        );
        Ok(id)
    }

    /// Issue #852 / #1566: Validate cross-contract proposal target and function.
    /// Target must be in the approved-targets set; function must be a known
    /// governance-gated entrypoint.
    fn validate_proposal_target(
        env: &Env,
        target: &Address,
        func: &Symbol,
    ) -> Result<(), GovernanceError> {
        // Self-targeted proposals are always allowed (upgrade, pause, etc.)
        if *target == env.current_contract_address() {
            return Ok(());
        }
        // Check target is a known approved contract.
        let approved: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::ApprovedTargets)
            .unwrap_or_else(|| Vec::new(env));
        if !approved.contains(target) {
            return Err(GovernanceError::InvalidConfig);
        }
        let allowed = *func == Symbol::new(env, "set_fee_config")
            || *func == Symbol::new(env, "set_supported_tokens")
            || *func == Symbol::new(env, "update_supported_tokens")
            || *func == Symbol::new(env, "set_registry_contract")
            || *func == Symbol::new(env, "set_guardian")
            || *func == Symbol::new(env, "pause")
            || *func == Symbol::new(env, "unpause")
            || *func == Symbol::new(env, "upgrade");
        if allowed {
            Ok(())
        } else {
            Err(GovernanceError::InvalidConfig)
        }
    }

    /// Registered voter casts a weighted vote for or against a proposal
    /// while voting is open. One vote per address per proposal.
    pub fn vote(
        env: Env,
        voter: Address,
        proposal_id: u64,
        support: bool,
    ) -> Result<(), GovernanceError> {
        voter.require_auth();
        let weight = voter_weight(&env, &voter);
        if weight == 0 {
            return Err(GovernanceError::NotVoter);
        }
        bump_instance(&env);

        let mut proposal = load_proposal(&env, proposal_id)?;
        if proposal.status != ProposalStatus::Voting {
            return Err(GovernanceError::VotingClosed);
        }
        if env.ledger().timestamp() > proposal.voting_ends_at {
            return Err(GovernanceError::VotingClosed);
        }

        let vote_key = DataKey::Vote(proposal_id, voter.clone());
        if env.storage().persistent().has(&vote_key) {
            return Err(GovernanceError::AlreadyVoted);
        }
        env.storage().persistent().set(&vote_key, &support);
        env.storage()
            .persistent()
            .extend_ttl(&vote_key, TTL_THRESHOLD, TTL_EXTEND);

        if support {
            proposal.votes_for += weight;
        } else {
            proposal.votes_against += weight;
        }
        save_proposal(&env, &proposal);

        env.events().publish(
            (t_governance(), symbol_short!("voted")),
            (EVENT_SCHEMA_VERSION, proposal_id, voter, support, weight),
        );
        Ok(())
    }

    /// After the voting period ends, anyone can queue a proposal that met
    /// quorum. Starts the timelock clock.
    pub fn queue(env: Env, caller: Address, proposal_id: u64) -> Result<(), GovernanceError> {
        caller.require_auth();
        bump_instance(&env);
        let mut proposal = load_proposal(&env, proposal_id)?;
        if proposal.status == ProposalStatus::Cancelled {
            return Err(GovernanceError::ProposalCancelled);
        }
        if proposal.status != ProposalStatus::Voting {
            return Err(GovernanceError::AlreadyQueued);
        }
        if env.ledger().timestamp() <= proposal.voting_ends_at {
            return Err(GovernanceError::VotingNotClosed);
        }

        let quorum: u64 = env
            .storage()
            .instance()
            .get(&DataKey::QuorumWeight)
            .ok_or(GovernanceError::NotInitialized)?;
        if proposal.votes_for < quorum || proposal.votes_for <= proposal.votes_against {
            proposal.status = ProposalStatus::Rejected;
            save_proposal(&env, &proposal);
            decrement_active_voting(&env);
            env.events().publish(
                (t_governance(), symbol_short!("rejected")),
                (EVENT_SCHEMA_VERSION, proposal_id),
            );
            return Ok(());
        }

        proposal.status = ProposalStatus::Queued;
        proposal.queued_at = env.ledger().timestamp();
        save_proposal(&env, &proposal);
        decrement_active_voting(&env);

        env.events().publish(
            (t_governance(), symbol_short!("queued")),
            (EVENT_SCHEMA_VERSION, proposal_id),
        );
        Ok(())
    }

    /// Cancel a proposal while it is Queued (during the timelock). Only
    /// callable by the guardian. Transitions the proposal to a terminal
    /// Cancelled state; cancelled proposals cannot be executed or re-queued.
    pub fn cancel_proposal(
        env: Env,
        caller: Address,
        proposal_id: u64,
    ) -> Result<(), GovernanceError> {
        caller.require_auth();
        let is_guardian = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Guardian)
            .map(|g| g == caller)
            .unwrap_or(false);
        if !is_guardian {
            return Err(GovernanceError::NotSelfGoverned);
        }

        let mut proposal = load_proposal(&env, proposal_id)?;
        // Check Cancelled terminal state first, matching execute/queue precedence (Issue #838)
        if proposal.status == ProposalStatus::Cancelled {
            return Err(GovernanceError::ProposalCancelled);
        }
        if proposal.status != ProposalStatus::Queued {
            return Err(GovernanceError::NotQueued);
        }

        proposal.status = ProposalStatus::Cancelled;
        save_proposal(&env, &proposal);

        env.events().publish(
            (t_governance(), symbol_short!("cancelled")),
            (EVENT_SCHEMA_VERSION, proposal_id),
        );
        Ok(())
    }

    /// After the timelock delay has elapsed since queuing, anyone can
    /// execute the proposal, invoking `target_contract::function_name(args)`.
    /// A direct-bypass attempt (calling execute before queue/timelock, or on
    /// a rejected/unqueued/cancelled proposal) is rejected by the status/time
    /// checks below — there is no other path to invoke the target contract
    /// through this contract.
    pub fn execute(env: Env, caller: Address, proposal_id: u64) -> Result<(), GovernanceError> {
        caller.require_auth();
        bump_instance(&env);
        let mut proposal = load_proposal(&env, proposal_id)?;
        if proposal.status == ProposalStatus::Cancelled {
            return Err(GovernanceError::ProposalCancelled);
        }
        if proposal.status != ProposalStatus::Queued {
            return Err(GovernanceError::NotQueued);
        }

        let timelock_key = match proposal.kind {
            ProposalKind::ParameterChange => DataKey::TimelockDelaySecs,
            ProposalKind::ContractUpgrade => DataKey::UpgradeTimelockDelaySecs,
        };
        let timelock_delay_secs: u64 = env
            .storage()
            .instance()
            .get(&timelock_key)
            .ok_or(GovernanceError::NotInitialized)?;
        if env.ledger().timestamp() < proposal.queued_at + timelock_delay_secs {
            return Err(GovernanceError::TimelockNotElapsed);
        }

        if proposal.target_contract == env.current_contract_address() {
            // Soroban disallows a contract invoking itself via
            // `invoke_contract` ("Contract re-entry is not allowed"), so a
            // self-targeted proposal (governance upgrading/pausing/
            // reconfiguring itself) is dispatched as a direct internal call
            // instead of a cross-contract one. Reaching this point already
            // means the full propose -> vote -> queue -> timelock gate
            // passed, so no separate caller-identity check is needed here —
            // that's what distinguishes this from a raw admin bypass.
            Self::execute_self_action(&env, &proposal.function_name, &proposal.args)?;
        } else {
            let _: Val = env.invoke_contract(
                &proposal.target_contract,
                &proposal.function_name,
                proposal.args.clone(),
            );
        }

        proposal.status = ProposalStatus::Executed;
        save_proposal(&env, &proposal);

        env.events().publish(
            (t_governance(), symbol_short!("executed")),
            (
                EVENT_SCHEMA_VERSION,
                proposal_id,
                proposal.target_contract,
                proposal.function_name,
            ),
        );
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Self-upgrade, guardian, pause (Issue #757)
    // -----------------------------------------------------------------------
    //
    // Governance is the root of authority for every other contract's
    // upgrade path, so *its own* upgrade/guardian/unpause changes can't fall
    // back to a raw admin key the way target contracts' bootstrap does —
    // that would just relocate the single-key risk #680 closed elsewhere
    // back into governance itself. They're only reachable by governance
    // executing a proposal against itself (`propose_upgrade`/`propose` with
    // `target_contract` == `env.current_contract_address()`).
    //
    // Unlike the cross-contract case, that can't be wired via `execute`'s
    // normal `env.invoke_contract` — Soroban disallows a contract invoking
    // itself ("Contract re-entry is not allowed"), independent of auth.
    // `execute` special-cases a self-targeted proposal and dispatches to
    // `execute_self_action` below as a direct internal call instead; there
    // is deliberately no public `#[contractimpl]` entrypoint for
    // `upgrade`/`set_guardian`/`unpause`/`migrate` on governance itself; the
    // only way to reach them is a proposal that has already cleared the
    // full propose -> vote -> queue -> timelock gate.

    fn execute_self_action(
        env: &Env,
        function_name: &Symbol,
        args: &Vec<Val>,
    ) -> Result<(), GovernanceError> {
        // Payload args are `(governance_address, ...)` — the leading address
        // keeps the encoding uniform with the cross-contract case (where
        // it's the callee's expected `admin_caller`/authorized-caller
        // position) even though it's redundant here.
        if *function_name == Symbol::new(env, "upgrade") {
            let new_wasm_hash: BytesN<32> = args
                .get(1)
                .ok_or(GovernanceError::InvalidConfig)?
                .into_val(env);
            env.deployer()
                .update_current_contract_wasm(new_wasm_hash.clone());
            env.events().publish(
                (t_governance(), symbol_short!("upgraded")),
                (EVENT_SCHEMA_VERSION, new_wasm_hash),
            );
            Ok(())
        } else if *function_name == Symbol::new(env, "set_guardian") {
            let guardian: Address = args
                .get(1)
                .ok_or(GovernanceError::InvalidConfig)?
                .into_val(env);
            env.storage().instance().set(&DataKey::Guardian, &guardian);
            // Issue #1574: emit guardian change event after state write.
            env.events().publish(
                (t_governance(), symbol_short!("grd_set")),
                (EVENT_SCHEMA_VERSION, guardian),
            );
            Ok(())
        } else if *function_name == Symbol::new(env, "unpause") {
            if !env
                .storage()
                .instance()
                .get(&DataKey::Paused)
                .unwrap_or(false)
            {
                return Err(GovernanceError::NotPaused);
            }
            env.storage().instance().set(&DataKey::Paused, &false);
            env.events().publish(
                (t_governance(), symbol_short!("unpausd")),
                (EVENT_SCHEMA_VERSION,),
            );
            Ok(())
        } else if *function_name == Symbol::new(env, "migrate") {
            let stored: u32 = env
                .storage()
                .instance()
                .get(&DataKey::SchemaVersion)
                .unwrap_or(0);
            reconcile_active_voting(env);
            env.storage()
                .instance()
                .set(&DataKey::SchemaVersion, &CURRENT_SCHEMA_VERSION);
            env.storage()
                .instance()
                .set(&DataKey::ActiveVotingMigrationComplete, &true);
            // Issue #1574: emit migration event after state write.
            env.events().publish(
                (t_governance(), symbol_short!("migrated")),
                (EVENT_SCHEMA_VERSION, stored, CURRENT_SCHEMA_VERSION),
            );
            Ok(())
        } else {
            Err(GovernanceError::InvalidConfig)
        }
    }

    /// Sets (or clears) the guardian allowed to `pause` instantly. Only
    /// reachable via `execute` against a self-targeted proposal — see module
    /// doc above.
    pub fn propose_set_guardian(
        env: Env,
        proposer: Address,
        guardian: Address,
    ) -> Result<u64, GovernanceError> {
        let func = Symbol::new(&env, "set_guardian");
        let mut args: Vec<Val> = Vec::new(&env);
        args.push_back(env.current_contract_address().into_val(&env));
        args.push_back(guardian.into_val(&env));
        Self::create_proposal(
            &env,
            proposer,
            env.current_contract_address(),
            func,
            args,
            ProposalKind::ParameterChange,
        )
    }

    /// Instant pause, callable *only* by the guardian — no timelock,
    /// matching the "lower-risk interim safeguard for the highest-severity
    /// live incidents" acceptance criterion. Deliberately does *not* gate
    /// `propose`/`vote`/`queue`/`execute`: governance must stay operable
    /// while paused so it remains the only path back to `unpause`, and so it
    /// can still be used to pause/fix every *other* contract.
    pub fn pause(env: Env, caller: Address) -> Result<(), GovernanceError> {
        caller.require_auth();
        bump_instance(&env);
        let is_guardian = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Guardian)
            .map(|g| g == caller)
            .unwrap_or(false);
        if !is_guardian {
            return Err(GovernanceError::NotSelfGoverned);
        }
        if env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
        {
            return Err(GovernanceError::AlreadyPaused);
        }
        env.storage().instance().set(&DataKey::Paused, &true);
        env.events().publish(
            (t_governance(), symbol_short!("paused")),
            (EVENT_SCHEMA_VERSION, caller),
        );
        Ok(())
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Permissionless TTL bump for instance storage. Called by contract entry points
    /// automatically, but also callable directly by keepers/cron to extend TTL during
    /// quiet periods with no user-initiated transactions. Requires no auth.
    pub fn bump_instance_ttl(env: Env) {
        bump_instance(&env);
    }

    pub fn get_schema_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::SchemaVersion)
            .unwrap_or(0)
    }

    // -----------------------------------------------------------------------
    // Views
    // -----------------------------------------------------------------------

    pub fn get_proposal(env: Env, proposal_id: u64) -> Result<Proposal, GovernanceError> {
        load_proposal(&env, proposal_id)
    }

    pub fn get_proposal_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::ProposalCount)
            .unwrap_or(0)
    }

    /// Page through proposals. `start` is a 1-indexed proposal id and at most
    /// `limit` (1..=50) proposals are returned, so `start=1, limit=10` yields
    /// ids 1..=10. `start == 0` is rejected with `InvalidConfig` (ids begin at
    /// 1), and a `start` beyond the proposal count returns an empty page.
    pub fn list_proposals(
        env: Env,
        start: u64,
        limit: u64,
    ) -> Result<Vec<Proposal>, GovernanceError> {
        let max_limit: u64 = 50;
        if start == 0 || limit == 0 || limit > max_limit {
            return Err(GovernanceError::InvalidConfig);
        }
        let count: u64 = env
            .storage()
            .instance()
            .get(&DataKey::ProposalCount)
            .unwrap_or(0);
        let mut result: Vec<Proposal> = Vec::new(&env);
        // `limit >= 1` here, so `start + limit - 1` is the last id of the page.
        let end = count.min(start.saturating_add(limit - 1));
        for id in start..=end {
            if let Some(p) = env
                .storage()
                .persistent()
                .get::<_, Proposal>(&DataKey::Proposal(id))
            {
                result.push_back(p);
            }
        }
        Ok(result)
    }

    pub fn get_voter_weight(env: Env, voter: Address) -> u64 {
        voter_weight(&env, &voter)
    }

    pub fn get_admin(env: Env) -> Result<Address, GovernanceError> {
        read_admin(&env)
    }

    pub fn get_quorum_weight(env: Env) -> Result<u64, GovernanceError> {
        env.storage()
            .instance()
            .get(&DataKey::QuorumWeight)
            .ok_or(GovernanceError::NotInitialized)
    }

    pub fn get_total_weight(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::TotalWeight)
            .unwrap_or(0)
    }

    pub fn get_upgrade_timelock_delay_secs(env: Env) -> Result<u64, GovernanceError> {
        env.storage()
            .instance()
            .get(&DataKey::UpgradeTimelockDelaySecs)
            .ok_or(GovernanceError::NotInitialized)
    }

    pub fn get_guardian(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Guardian)
    }

    /// Register the set of approved target contract addresses for cross-contract proposals.
    /// Admin-only. Replaces the full set on each call (Issue #1566). The set
    /// holds at most `MAX_APPROVED_TARGETS` (20) addresses and must not contain
    /// duplicates; otherwise the call fails with `InvalidConfig` and the
    /// existing set is left unchanged (Issue #1631).
    pub fn set_approved_targets(
        env: Env,
        caller: Address,
        targets: Vec<Address>,
    ) -> Result<(), GovernanceError> {
        caller.require_auth();
        let admin = read_admin(&env)?;
        if caller != admin {
            return Err(GovernanceError::NotAdmin);
        }
        if targets.len() > MAX_APPROVED_TARGETS {
            return Err(GovernanceError::InvalidConfig);
        }
        for i in 0..targets.len() {
            let a = targets.get_unchecked(i);
            for j in (i + 1)..targets.len() {
                if a == targets.get_unchecked(j) {
                    return Err(GovernanceError::InvalidConfig);
                }
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::ApprovedTargets, &targets);
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn read_admin(env: &Env) -> Result<Address, GovernanceError> {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(GovernanceError::NotInitialized)
}

fn voter_weight(env: &Env, voter: &Address) -> u64 {
    env.storage()
        .instance()
        .get(&DataKey::VoterWeight(voter.clone()))
        .unwrap_or(0)
}

/// Issue #1247 / Issue #1568 / Issue #1630: O(1) check whether any proposal can
/// still accept votes. The counter is incremented when a proposal enters the
/// Voting state and decremented when `queue` moves it out (queued or
/// rejected), but an expired proposal stays in `Voting` until someone queues
/// it. To keep voter weights from being locked indefinitely by such a
/// proposal, a nonzero counter only locks while the voting window is open.
/// `voting_period_secs` is fixed for every proposal, so the newest proposal
/// always has the latest `voting_ends_at`: once it has expired (or left
/// `Voting`), every earlier proposal has expired too. `vote` accepts votes up
/// to and including `voting_ends_at`, so the lock mirrors that boundary.
fn any_proposal_accepting_votes(env: &Env) -> bool {
    let active: u64 = env
        .storage()
        .instance()
        .get::<_, u64>(&DataKey::ActiveVotingCount)
        .unwrap_or(0);
    if active == 0 {
        return false;
    }
    let latest_id: u64 = env
        .storage()
        .instance()
        .get(&DataKey::ProposalCount)
        .unwrap_or(0);
    match env
        .storage()
        .persistent()
        .get::<_, Proposal>(&DataKey::Proposal(latest_id))
    {
        Some(p) => {
            p.status == ProposalStatus::Voting && env.ledger().timestamp() <= p.voting_ends_at
        }
        None => false,
    }
}

fn active_voting_migration_ready(env: &Env) -> bool {
    let schema: u32 = env
        .storage()
        .instance()
        .get(&DataKey::SchemaVersion)
        .unwrap_or(0);
    schema >= CURRENT_SCHEMA_VERSION
        && env
            .storage()
            .instance()
            .get(&DataKey::ActiveVotingMigrationComplete)
            .unwrap_or(false)
        && env.storage().instance().has(&DataKey::ActiveVotingCount)
}

fn reconcile_active_voting(env: &Env) {
    let proposal_count = env
        .storage()
        .instance()
        .get(&DataKey::ProposalCount)
        .unwrap_or(0u64);
    let mut active = 0u64;
    let mut proposal_id = 1u64;
    while proposal_id <= proposal_count {
        if let Some(proposal) = env
            .storage()
            .persistent()
            .get::<_, Proposal>(&DataKey::Proposal(proposal_id))
        {
            if proposal.status == ProposalStatus::Voting {
                active += 1;
            }
        }
        proposal_id += 1;
    }
    env.storage()
        .instance()
        .set(&DataKey::ActiveVotingCount, &active);
}

fn increment_active_voting(env: &Env) {
    let n: u64 = env
        .storage()
        .instance()
        .get(&DataKey::ActiveVotingCount)
        .unwrap_or(0);
    env.storage()
        .instance()
        .set(&DataKey::ActiveVotingCount, &(n + 1));
}

fn decrement_active_voting(env: &Env) {
    let n: u64 = env
        .storage()
        .instance()
        .get(&DataKey::ActiveVotingCount)
        .unwrap_or(0);
    if n > 0 {
        env.storage()
            .instance()
            .set(&DataKey::ActiveVotingCount, &(n - 1));
    }
}

fn load_proposal(env: &Env, id: u64) -> Result<Proposal, GovernanceError> {
    env.storage()
        .persistent()
        .get(&DataKey::Proposal(id))
        .ok_or(GovernanceError::ProposalNotFound)
}

fn save_proposal(env: &Env, p: &Proposal) {
    env.storage().persistent().set(&DataKey::Proposal(p.id), p);
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::Proposal(p.id), TTL_THRESHOLD, TTL_EXTEND);
}

#[cfg(test)]
mod invariant_tests;
#[cfg(test)]
mod test;
