#![no_std]
use soroban_sdk::{
    contract, contractclient, contracterror, contractimpl, contracttype, symbol_short, token,
    Address, BytesN, Env, Map, String, Vec,
};

// Errors
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EscrowError {
    AlreadyInitialized = 1,
    MustSupportTwoTokens = 2,
    AmountMustBePositive = 3,
    ContractNotInitialized = 4,
    UnsupportedToken = 5,
    OrderDoesNotExist = 6,
    NotBuyer = 7,
    OrderNotPending = 8,
    OrderNotExpired = 9,
    NotFarmer = 10,
    OrderNotDelivered = 11,
    OrderNotDisputed = 12,
    DisputeAlreadyExists = 13,
    NotAdmin = 14,
    NotOrderParticipant = 15,
    InvalidSplitRatio = 16,
    ArithmeticError = 17,
    BuyerCannotEqualFarmer = 18,
    TokenWhitelistEmpty = 19,
    FeeRateTooHigh = 20,
    NotGoverned = 21,
    RouterNotConfigured = 22,
    SlippageToleranceExceeded = 23,
    InvalidSlippageTolerance = 24,
    InvalidGovernanceContract = 25,
    /// Issue #652: caller did not match the configured independent attester
    /// for `mark_delivered`.
    NotAttester = 26,
    ArbitrationNotConfigured = 27,
    ArbitratorNotFound = 28,
    AlreadyVoted = 29,
    CancelWindowClosed = 30,
    /// Issue #654: multi-party split order errors.
    SplitSharesMustSumToTotal = 31,
    SplitOrderNotFullyFunded = 32,
    NotCoBuyer = 33,
    AlreadyContributed = 34,
    AlreadyConfirmed = 35,
    SplitOrderAlreadyFunded = 36,
    EmptyCoBuyerList = 37,
    SplitOrderNotDisputed = 38,
    SplitOrderAlreadyDisputed = 39,
    /// Issue #757: guardian/governance-gated pause.
    ContractPaused = 40,
    AlreadyPaused = 41,
    NotPaused = 42,
    /// Issue #1245: `set_arbitrators` must reject duplicate addresses so a
    /// single stored vote cannot be counted more than once toward quorum.
    DuplicateArbitrator = 43,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum OrderStatus {
    Pending,
    Disputed,
    Completed,
    Refunded,
}

#[contracttype]
#[derive(Clone, Eq, PartialEq)]
pub enum DisputeResolution {
    Refund,
    Release,
    Split(u32),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Order {
    pub buyer: Address,
    pub farmer: Address,
    pub token: Address,
    pub amount: i128,
    pub timestamp: u64,
    pub delivery_timestamp: u64,
    pub status: OrderStatus,
}

/// Multi-party split order (Issue #654): several co-buyers pool
/// independently-funded shares into a single escrow record for one delivery,
/// distinct from group-order aggregation (which pools separate orders toward
/// a farmer's target quantity rather than pooling contributions into one
/// escrow record).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SplitOrderStatus {
    /// Awaiting funding from one or more co-buyers.
    Funding,
    /// Fully funded; awaiting delivery + confirmation.
    Active,
    Completed,
    Refunded,
    Disputed,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitOrder {
    pub farmer: Address,
    pub token: Address,
    /// Sum of all co-buyer shares (gross, before the platform fee).
    pub total_amount: i128,
    pub co_buyers: Vec<Address>,
    /// Each co-buyer's pledged share of `total_amount`.
    pub shares: Map<Address, i128>,
    pub funded: Map<Address, bool>,
    pub confirmed: Map<Address, bool>,
    pub funded_count: u32,
    pub confirmed_count: u32,
    /// Sum of shares belonging to co-buyers who have confirmed receipt, used
    /// for the majority-by-value release threshold.
    pub confirmed_value: i128,
    /// Net amount held in escrow once fully funded (`total_amount` minus the
    /// platform fee, taken once at full-funding time).
    pub net_amount: i128,
    pub timestamp: u64,
    pub delivery_timestamp: u64,
    pub status: SplitOrderStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CampaignStatus {
    Active,
    Settled,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Investment {
    pub amount: i128,
    pub claimed: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Campaign {
    pub admin: Address,
    pub farmer: Address,
    pub token: Address,
    pub total_invested: i128,
    pub return_rate_bps: u32,
    pub created_at: u64,
    pub settled_at: Option<u64>,
    pub status: CampaignStatus,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Dispute {
    pub order_id: u64,
    pub opened_by: Address,
    pub reason: String,
    pub evidence_hash: String,
    pub timestamp: u64,
    pub resolved: bool,
}

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Order(u64),
    Dispute(u64),
    BuyerOrders(Address),
    FarmerOrders(Address),
    OrderCount,
    SupportedTokens,
    Admin,
    FeeCollector,
    /// Configurable fee rate in basis points (Issue #660). Defaults to 300
    /// (3%) when unset, preserving the previously-hardcoded fee behavior.
    FeeRateBps,
    /// Governance contract authorized to change fee/token-whitelist
    /// parameters (Issue #660). Falls back to admin-only while unset.
    GovernanceContract,
    /// Router contract used for cross-token settlement (Issue #591).
    PathPaymentRouter,
    /// Configurable slippage tolerance in basis points for path-payment
    /// settlement (Issue #591). Defaults to 100 (1%) when unset.
    MaxSlippageBps,
    /// On-chain reputation registry (Issue #592). Optional: if unset,
    /// reputation reporting is skipped entirely.
    RegistryContract,
    /// Independent attester role (Issue #652), ported from production_escrow's
    /// `set_attester`/`mark_harvest` pattern. Required co-signer on
    /// `mark_delivered` so the farmer can no longer unilaterally self-attest
    /// delivery and cut off the buyer's automatic refund-on-expiry path.
    Attester,
    /// Arbitrator pool addresses (Issue #652 drift fix, ported from
    /// production_escrow's arbitrator-voting dispute resolution).
    Arbitrators,
    /// Minimum number of arbitrator votes required to resolve a dispute.
    Quorum,
    /// Track per-arbitrator vote per-order dispute resolution.
    ArbitratorVote(u64, Address),
    /// Multi-party split order (Issue #654).
    SplitOrder(u64),
    SplitOrderCount,
    SplitOrderDispute(u64),
    /// On-chain storage layout version (Issue #757).
    SchemaVersion,
    /// Guardian allowed to `pause` instantly (Issue #757).
    Guardian,
    /// Whether the contract is currently paused (Issue #757).
    Paused,
    /// Issue #1573: bounded paged order index for a buyer.
    /// `BuyerOrderCount(buyer)` → u64 total; `BuyerOrderAt(buyer, idx)` → order_id.
    BuyerOrderCount(Address),
    BuyerOrderAt(Address, u64),
    /// Issue #1573: bounded paged order index for a farmer.
    /// `FarmerOrderCount(farmer)` → u64 total; `FarmerOrderAt(farmer, idx)` → order_id.
    FarmerOrderCount(Address),
    FarmerOrderAt(Address, u64),
    /// Issue #1573: cursor tracking legacy-vector migration progress per account.
    BuyerOrderMigrationDone(Address),
    FarmerOrderMigrationDone(Address),
}

/// Current on-chain storage layout version (Issue #757). Bump when a stored
/// `#[contracttype]` gains/loses/reshapes a field, and extend `migrate` to
/// translate existing entries — see `docs/CONTRACT_UPGRADES.md`.
const CURRENT_SCHEMA_VERSION: u32 = 1;

/// Cross-contract interface for a Stellar path-payment router (e.g. a Soroswap-style
/// AMM/DEX contract). Soroban contracts cannot invoke the classic
/// `PathPaymentStrictSend` ledger operation directly, so conversion is delegated to a
/// router contract implementing this interface, which performs the strict-send path
/// payment and delivers `dest_token` to `to`.
#[contractclient(name = "PathPaymentRouterClient")]
pub trait PathPaymentRouterTrait {
    /// Sends exactly `send_amount` of `send_token` from `from`, routes it through
    /// Stellar's path-payment-strict-send primitive, and delivers at least
    /// `dest_min` of `dest_token` to `to`. Returns the actual amount of `dest_token`
    /// delivered.
    fn swap_exact_in(
        env: Env,
        from: Address,
        to: Address,
        send_token: Address,
        dest_token: Address,
        send_amount: i128,
        dest_min: i128,
    ) -> i128;

    /// Returns the router's current expected `dest_token` output for converting
    /// `send_amount` of `send_token`, without moving funds. Used as the reference
    /// price against which the contract's configurable slippage tolerance is applied.
    fn get_quote(env: Env, send_token: Address, dest_token: Address, send_amount: i128) -> i128;
}

const NINETY_SIX_HOURS_IN_SECONDS: u64 = 96 * 60 * 60;

/// Buyer-initiated cancellation window (Issue #653): a buyer may cancel a
/// still-pending, not-yet-delivered order for a full refund within this many
/// seconds of `order.timestamp`, rather than waiting out the full 96-hour
/// expiry window.
const CANCEL_WINDOW_SECONDS: u64 = 30 * 60;

const TTL_THRESHOLD: u32 = 1000;
const TTL_EXTEND_TO: u32 = 100_000;

/// Fee rate used before `set_fee_config` has ever been called, matching the
/// previously-hardcoded 3% fee in `create_order`.
const DEFAULT_FEE_RATE_BPS: u32 = 300;

/// Slippage tolerance used before `set_max_slippage_bps` has ever been called.
const DEFAULT_MAX_SLIPPAGE_BPS: u32 = 100; // 1%

fn read_max_slippage_bps(env: &Env) -> u32 {
    env.storage()
        .instance()
        .get(&DataKey::MaxSlippageBps)
        .unwrap_or(DEFAULT_MAX_SLIPPAGE_BPS)
}

/// Records bookkeeping (order id, storage, indices, event) for a newly funded order
/// whose settlement-token `net_amount` is already held in escrow.
fn record_new_order(
    env: &Env,
    buyer: Address,
    farmer: Address,
    token: Address,
    net_amount: i128,
    gross_amount: i128,
) -> u64 {
    let instance_storage = env.storage().instance();
    let order_id: u64 = instance_storage.get(&DataKey::OrderCount).unwrap_or(0u64) + 1;
    instance_storage.set(&DataKey::OrderCount, &order_id);

    let timestamp = env.ledger().timestamp();

    let persistent_storage = env.storage().persistent();
    let order_key = DataKey::Order(order_id);
    let order = Order {
        buyer: buyer.clone(),
        farmer: farmer.clone(),
        token: token.clone(),
        amount: net_amount,
        timestamp,
        delivery_timestamp: 0,
        status: OrderStatus::Pending,
    };

    env.events().publish(
        (symbol_short!("order"), symbol_short!("created")),
        (order_id, buyer.clone(), farmer.clone(), gross_amount, token),
    );

    persistent_storage.set(&order_key, &order);
    persistent_storage.extend_ttl(&order_key, TTL_THRESHOLD, TTL_EXTEND_TO);

    // Issue #1573: use bounded indexed storage (O(1) per write) instead of
    // the growing unbounded Vec that caused `BuyerOrders`/`FarmerOrders` to
    // accumulate without bound. The old `BuyerOrders`/`FarmerOrders` keys are
    // kept for legacy reads; `migrate_order_indexes` backfills them into the
    // new indexed keys on request.
    let buyer_count_key = DataKey::BuyerOrderCount(buyer.clone());
    let buyer_idx: u64 = persistent_storage.get(&buyer_count_key).unwrap_or(0);
    persistent_storage.set(&DataKey::BuyerOrderAt(buyer.clone(), buyer_idx), &order_id);
    persistent_storage.extend_ttl(
        &DataKey::BuyerOrderAt(buyer.clone(), buyer_idx),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
    persistent_storage.set(&buyer_count_key, &(buyer_idx + 1));

    let farmer_count_key = DataKey::FarmerOrderCount(farmer.clone());
    let farmer_idx: u64 = persistent_storage.get(&farmer_count_key).unwrap_or(0);
    persistent_storage.set(&DataKey::FarmerOrderAt(farmer.clone(), farmer_idx), &order_id);
    persistent_storage.extend_ttl(
        &DataKey::FarmerOrderAt(farmer.clone(), farmer_idx),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
    persistent_storage.set(&farmer_count_key, &(farmer_idx + 1));

    order_id
}

/// Reports an order outcome to the configured reputation registry, if any. Best
/// effort by design: an unconfigured registry (the common case for deployments that
/// don't opt into on-chain reputation) is a no-op, not an error. `disputed_buyer_share_bps`
/// is `None` for a clean `confirm_receipt`, `Some(bps)` for a resolved dispute.
fn report_reputation_outcome(env: &Env, farmer: &Address, disputed_buyer_share_bps: Option<u32>) {
    if let Some(registry) = env
        .storage()
        .instance()
        .get::<_, Address>(&DataKey::RegistryContract)
    {
        registry_client::record_order_outcome(env, &registry, farmer, disputed_buyer_share_bps);
    }
}

/// Minimal registry contract client for the reputation cross-contract call (Issue #592).
/// Uses raw `invoke_contract` rather than a typed client so this crate does not need to
/// depend on the registry crate directly.
mod registry_client {
    use soroban_sdk::{Address, Env, IntoVal, Symbol, Val, Vec};

    pub fn record_order_outcome(
        env: &Env,
        registry: &Address,
        farmer: &Address,
        disputed_buyer_share_bps: Option<u32>,
    ) {
        let func = Symbol::new(env, "record_order_outcome");
        let mut args: Vec<Val> = Vec::new(env);
        args.push_back(env.current_contract_address().into_val(env));
        args.push_back(farmer.clone().into_val(env));
        args.push_back(disputed_buyer_share_bps.into_val(env));
        let _: Val = env.invoke_contract(registry, &func, args);
    }
}

/// Verifies a candidate governance address is a real deployed governance contract
/// (Issue #680), so `set_governance_contract` can't be pointed at an arbitrary
/// admin-controlled address. Uses raw `try_invoke_contract` against a known
/// view function (`get_admin`) rather than a typed client, returning an error
/// instead of trapping so the caller gets a clean `InvalidGovernanceContract`.
mod governance_client {
    use soroban_sdk::{Address, Env, Error as HostError, Symbol, Val, Vec};

    pub fn verify(env: &Env, governance: &Address) -> Result<(), ()> {
        let func = Symbol::new(env, "get_admin");
        let args: Vec<Val> = Vec::new(env);
        match env.try_invoke_contract::<Val, HostError>(governance, &func, args) {
            Ok(_) => Ok(()),
            Err(_) => Err(()),
        }
    }
}

fn read_order(env: &Env, order_id: u64) -> Result<Order, EscrowError> {
    env.storage()
        .persistent()
        .get(&DataKey::Order(order_id))
        .ok_or(EscrowError::OrderDoesNotExist)
}

fn write_order(env: &Env, order_id: u64, order: &Order) {
    env.storage()
        .persistent()
        .set(&DataKey::Order(order_id), order);
    env.storage()
        .persistent()
        .extend_ttl(&DataKey::Order(order_id), TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn read_dispute(env: &Env, order_id: u64) -> Result<Dispute, EscrowError> {
    env.storage()
        .persistent()
        .get(&DataKey::Dispute(order_id))
        .ok_or(EscrowError::OrderNotDisputed)
}

fn write_dispute(env: &Env, order_id: u64, dispute: &Dispute) {
    env.storage()
        .persistent()
        .set(&DataKey::Dispute(order_id), dispute);
    env.storage().persistent().extend_ttl(
        &DataKey::Dispute(order_id),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}

fn read_split_order(env: &Env, order_id: u64) -> Result<SplitOrder, EscrowError> {
    env.storage()
        .persistent()
        .get(&DataKey::SplitOrder(order_id))
        .ok_or(EscrowError::OrderDoesNotExist)
}

fn write_split_order(env: &Env, order_id: u64, order: &SplitOrder) {
    env.storage()
        .persistent()
        .set(&DataKey::SplitOrder(order_id), order);
    env.storage().persistent().extend_ttl(
        &DataKey::SplitOrder(order_id),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}

fn read_split_dispute(env: &Env, order_id: u64) -> Result<Dispute, EscrowError> {
    env.storage()
        .persistent()
        .get(&DataKey::SplitOrderDispute(order_id))
        .ok_or(EscrowError::OrderNotDisputed)
}

fn write_split_dispute(env: &Env, order_id: u64, dispute: &Dispute) {
    env.storage()
        .persistent()
        .set(&DataKey::SplitOrderDispute(order_id), dispute);
    env.storage().persistent().extend_ttl(
        &DataKey::SplitOrderDispute(order_id),
        TTL_THRESHOLD,
        TTL_EXTEND_TO,
    );
}

/// Refunds each co-buyer their pro-rata share of `pool` (out of
/// `order.total_amount`), used by both dispute-triggered refunds and
/// dispute-triggered partial splits. Integer-division dust from rounding is
/// left in the contract, matching this contract's existing `Split`
/// dispute-resolution rounding convention.
fn refund_split_order_pro_rata(
    env: &Env,
    order: &SplitOrder,
    pool: i128,
) -> Result<(), EscrowError> {
    if pool <= 0 {
        return Ok(());
    }
    let token_client = token::Client::new(env, &order.token);
    for co_buyer in order.co_buyers.iter() {
        let share = order.shares.get(co_buyer.clone()).unwrap_or(0);
        if share <= 0 {
            continue;
        }
        let refund_amount = pool
            .checked_mul(share)
            .ok_or(EscrowError::ArithmeticError)?
            / order.total_amount;
        if refund_amount > 0 {
            token_client.transfer(&env.current_contract_address(), &co_buyer, &refund_amount);
        }
    }
    Ok(())
}

fn resolve_escrow_dispute_internal(
    env: &Env,
    order_id: u64,
    resolution: DisputeResolution,
) -> Result<(), EscrowError> {
    let mut order = read_order(env, order_id)?;
    let mut dispute = read_dispute(env, order_id)?;

    // Tracks what fraction of the escrowed amount the buyer ended up with, so
    // the resolved outcome can be reported to the reputation registry below
    // (Issue #652 drift fix: this was previously only wired up for
    // `confirm_receipt`, never for dispute resolution).
    let buyer_share_bps: u32;

    // Issue #848: Compute amounts BEFORE any state writes or token transfers (CEI pattern)
    let (refund_amount, release_amount, new_status) = match resolution.clone() {
        DisputeResolution::Refund => {
            buyer_share_bps = 10_000;
            (order.amount, 0, OrderStatus::Refunded)
        }
        DisputeResolution::Release => {
            buyer_share_bps = 0;
            (0, order.amount, OrderStatus::Completed)
        }
        DisputeResolution::Split(split_bps) => {
            if split_bps > 10_000 {
                return Err(EscrowError::InvalidSplitRatio);
            }
            buyer_share_bps = split_bps;
            let refund = order
                .amount
                .checked_mul(buyer_share_bps as i128)
                .ok_or(EscrowError::ArithmeticError)?
                / 10_000;
            let release = order
                .amount
                .checked_sub(refund)
                .ok_or(EscrowError::ArithmeticError)?;
            (refund, release, OrderStatus::Completed)
        }
    };

    // Issue #848: Complete ALL state writes BEFORE any token transfers (CEI pattern)
    order.status = new_status;
    dispute.resolved = true;
    write_order(env, order_id, &order);
    write_dispute(env, order_id, &dispute);

    // Issue #848: Token transfers happen LAST, after all state is finalized
    let token_client = token::Client::new(env, &order.token);
    if refund_amount > 0 {
        token_client.transfer(
            &env.current_contract_address(),
            &order.buyer,
            &refund_amount,
        );
    }
    if release_amount > 0 {
        token_client.transfer(
            &env.current_contract_address(),
            &order.farmer,
            &release_amount,
        );
    }

    report_reputation_outcome(env, &order.farmer, Some(buyer_share_bps));

    env.events().publish(
        (symbol_short!("order"), symbol_short!("resolved")),
        (order_id, resolution, order.buyer, order.farmer),
    );

    Ok(())
}

fn read_admin(env: &Env) -> Result<Address, EscrowError> {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .ok_or(EscrowError::ContractNotInitialized)
}

/// Resolves the party authorized to co-sign `mark_delivered` (Issue #652).
/// Falls back to the admin address while no dedicated attester has been
/// configured via `set_attester`, mirroring the governance-fallback
/// convention already used elsewhere in this contract so existing
/// deployments/tests are not bricked by this fix. Once `set_attester` is
/// called, only that address may co-sign.
fn read_attester(env: &Env) -> Result<Address, EscrowError> {
    if let Some(attester) = env
        .storage()
        .instance()
        .get::<_, Address>(&DataKey::Attester)
    {
        return Ok(attester);
    }
    read_admin(env)
}

/// Enforces that `caller` is the authorized party for governance-gated
/// parameters (Issue #660): the governance contract if one has been set via
/// `set_governance_contract`, otherwise the raw admin as a fallback so a
/// deployment that never configures governance keeps working exactly as
/// before.
fn require_governed_caller(env: &Env, caller: &Address) -> Result<(), EscrowError> {
    if let Some(governance) = env
        .storage()
        .instance()
        .get::<_, Address>(&DataKey::GovernanceContract)
    {
        if *caller != governance {
            return Err(EscrowError::NotGoverned);
        }
        return Ok(());
    }
    let admin_addr = read_admin(env)?;
    if *caller != admin_addr {
        return Err(EscrowError::NotAdmin);
    }
    Ok(())
}

fn require_not_paused(env: &Env) -> Result<(), EscrowError> {
    if env
        .storage()
        .instance()
        .get(&DataKey::Paused)
        .unwrap_or(false)
    {
        return Err(EscrowError::ContractPaused);
    }
    Ok(())
}

#[contract]
pub struct EscrowContract;

#[contractimpl]
impl EscrowContract {
    pub fn initialize(
        env: Env,
        admin: Address,
        fee_collector: Address,
        supported_tokens: Vec<Address>,
    ) -> Result<(), EscrowError> {
        let storage = env.storage().instance();
        if storage.has(&DataKey::Admin) {
            return Err(EscrowError::AlreadyInitialized);
        }
        // Issue #843: initialize() must require the admin's authorization so a
        // front-runner who never signed cannot seize admin on a fresh deploy.
        // Mirrors production_escrow/weather-insurance.
        admin.require_auth();
        // Issue #849: Check is_empty() FIRST before len() < 2, or remove the dead TokenWhitelistEmpty variant
        // Since the requirement is "MustSupportTwoTokens", we remove the redundant empty check
        if supported_tokens.len() < 2 {
            return Err(EscrowError::MustSupportTwoTokens);
        }
        storage.set(&DataKey::Admin, &admin);
        storage.set(&DataKey::SupportedTokens, &supported_tokens);
        env.storage()
            .instance()
            .set(&DataKey::FeeCollector, &fee_collector);
        env.storage()
            .instance()
            .set(&DataKey::SchemaVersion, &CURRENT_SCHEMA_VERSION);
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Upgrade, guardian, pause (Issue #757)
    // -----------------------------------------------------------------------

    /// Upgrades this contract's WASM. Governance-gated the same way as
    /// `set_fee_config`/`set_supported_tokens`: admin-only while no
    /// governance contract is configured, governance-only once it is —
    /// reuses the existing propose -> vote -> queue -> execute flow rather
    /// than a second privileged pathway. Callers should use governance's
    /// `propose_upgrade`, which tags the proposal so the *longer* upgrade
    /// timelock applies. See `docs/CONTRACT_UPGRADES.md` for the required
    /// pause -> upgrade -> migrate -> unpause sequencing for any upgrade
    /// that changes stored data shape.
    pub fn upgrade(
        env: Env,
        caller: Address,
        new_wasm_hash: BytesN<32>,
    ) -> Result<(), EscrowError> {
        caller.require_auth();
        require_governed_caller(&env, &caller)?;
        env.deployer()
            .update_current_contract_wasm(new_wasm_hash.clone());
        env.events().publish(
            (symbol_short!("order"), symbol_short!("upgraded")),
            (new_wasm_hash,),
        );
        Ok(())
    }

    /// Sets the guardian allowed to `pause` instantly. Governance-gated
    /// identically to `set_governance_contract` — never a standing raw-admin
    /// power once governance is configured.
    pub fn set_guardian(env: Env, caller: Address, guardian: Address) -> Result<(), EscrowError> {
        caller.require_auth();
        require_governed_caller(&env, &caller)?;
        env.storage().instance().set(&DataKey::Guardian, &guardian);
        Ok(())
    }

    /// Instant pause — no timelock — callable by the guardian or the
    /// configured governance contract. The lower-risk interim safeguard for
    /// a live incident while the slower governance upgrade/fix flow runs.
    pub fn pause(env: Env, caller: Address) -> Result<(), EscrowError> {
        caller.require_auth();
        let is_guardian = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::Guardian)
            .map(|g| g == caller)
            .unwrap_or(false);
        let is_governance = env
            .storage()
            .instance()
            .get::<_, Address>(&DataKey::GovernanceContract)
            .map(|g| g == caller)
            .unwrap_or(false);
        if !is_guardian && !is_governance {
            return Err(EscrowError::NotAdmin);
        }
        if env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
        {
            return Err(EscrowError::AlreadyPaused);
        }
        env.storage().instance().set(&DataKey::Paused, &true);
        env.events()
            .publish((symbol_short!("order"), symbol_short!("paused")), (caller,));
        Ok(())
    }

    /// Unpause. Deliberately governance-only (never the guardian) — recovery
    /// from an emergency pause goes through the accountable, slower path, so
    /// a compromised guardian key can halt operations but never resume them
    /// unilaterally or hold the contract hostage.
    pub fn unpause(env: Env, caller: Address) -> Result<(), EscrowError> {
        caller.require_auth();
        require_governed_caller(&env, &caller)?;
        if !env
            .storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
        {
            return Err(EscrowError::NotPaused);
        }
        env.storage().instance().set(&DataKey::Paused, &false);
        env.events().publish(
            (symbol_short!("order"), symbol_short!("unpausd")),
            (caller,),
        );
        Ok(())
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage()
            .instance()
            .get(&DataKey::Paused)
            .unwrap_or(false)
    }

    /// Storage migration hook. This contract's schema hasn't changed since
    /// `CURRENT_SCHEMA_VERSION` was introduced — nothing to translate yet.
    /// A future layout-changing upgrade extends this with an old-shape read
    /// + new-shape write per affected `DataKey`, following the worked
    /// example in `investment_basket::migrate_baskets`. Governance-gated,
    /// and expected to run while `is_paused()` — see
    /// `docs/CONTRACT_UPGRADES.md`.
    pub fn migrate(env: Env, caller: Address) -> Result<u32, EscrowError> {
        caller.require_auth();
        require_governed_caller(&env, &caller)?;
        let stored: u32 = env
            .storage()
            .instance()
            .get(&DataKey::SchemaVersion)
            .unwrap_or(0);
        if stored < CURRENT_SCHEMA_VERSION {
            env.storage()
                .instance()
                .set(&DataKey::SchemaVersion, &CURRENT_SCHEMA_VERSION);
        }
        Ok(CURRENT_SCHEMA_VERSION)
    }

    pub fn get_schema_version(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::SchemaVersion)
            .unwrap_or(0)
    }

    pub fn get_guardian(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Guardian)
    }

    pub fn create_order(
        env: Env,
        buyer: Address,
        farmer: Address,
        token: Address,
        amount: i128,
    ) -> Result<u64, EscrowError> {
        buyer.require_auth();
        require_not_paused(&env)?;

        if buyer == farmer {
            return Err(EscrowError::BuyerCannotEqualFarmer);
        }

        if amount <= 0 {
            return Err(EscrowError::AmountMustBePositive);
        }

        let instance_storage = env.storage().instance();

        let supported_tokens: Vec<Address> = instance_storage
            .get(&DataKey::SupportedTokens)
            .ok_or(EscrowError::ContractNotInitialized)?;

        if !supported_tokens.contains(&token) {
            return Err(EscrowError::UnsupportedToken);
        }

        let token_client = token::Client::new(&env, &token);

        let fee_collector: Address = env
            .storage()
            .instance()
            .get(&DataKey::FeeCollector)
            .ok_or(EscrowError::ContractNotInitialized)?;

        // Fee rate is configurable via set_fee_config (Issue #660); defaults
        // to the historical hardcoded 3% when never configured.
        let fee_rate_bps: u32 = env
            .storage()
            .instance()
            .get(&DataKey::FeeRateBps)
            .unwrap_or(DEFAULT_FEE_RATE_BPS);
        let fee = amount
            .checked_mul(fee_rate_bps as i128)
            .ok_or(EscrowError::ArithmeticError)?
            / 10_000;
        let net_amount = amount
            .checked_sub(fee)
            .ok_or(EscrowError::ArithmeticError)?;

        token_client.transfer(&buyer, &fee_collector, &fee);
        token_client.transfer(&buyer, &env.current_contract_address(), &net_amount);

        let order_id = record_new_order(&env, buyer, farmer, token, net_amount, amount);

        Ok(order_id)
    }

    /// Cross-token settlement (Issue #591): the buyer funds the order with any
    /// `source_token` they hold. That amount is routed through Stellar's
    /// path-payment-strict-send primitive (via the configured router contract) and
    /// converted into `settlement_token`, which must be on the escrow's supported-token
    /// allow-list. `min_dest_amount` is the buyer's own strict-send floor; the order is
    /// also rejected if the router's actual output falls short of its own quoted price
    /// by more than the contract-wide configurable slippage tolerance.
    pub fn create_order_via_path_payment(
        env: Env,
        buyer: Address,
        farmer: Address,
        source_token: Address,
        source_amount: i128,
        settlement_token: Address,
        min_dest_amount: i128,
    ) -> Result<u64, EscrowError> {
        buyer.require_auth();
        require_not_paused(&env)?;

        if buyer == farmer {
            return Err(EscrowError::BuyerCannotEqualFarmer);
        }
        if source_amount <= 0 {
            return Err(EscrowError::AmountMustBePositive);
        }
        if min_dest_amount <= 0 {
            return Err(EscrowError::AmountMustBePositive);
        }

        let instance_storage = env.storage().instance();

        let supported_tokens: Vec<Address> = instance_storage
            .get(&DataKey::SupportedTokens)
            .ok_or(EscrowError::ContractNotInitialized)?;
        if !supported_tokens.contains(&settlement_token) {
            return Err(EscrowError::UnsupportedToken);
        }

        let router: Address = instance_storage
            .get(&DataKey::PathPaymentRouter)
            .ok_or(EscrowError::RouterNotConfigured)?;

        let router_client = PathPaymentRouterClient::new(&env, &router);

        // The contract's configurable slippage tolerance is enforced against the
        // router's quoted price at execution time, independent of the buyer-supplied
        // `min_dest_amount` floor. This guards against the buyer's floor being set too
        // loose (or manipulated) — the stricter of the two bounds always wins.
        let quoted_amount =
            router_client.get_quote(&source_token, &settlement_token, &source_amount);
        let max_slippage_bps = read_max_slippage_bps(&env);
        let max_allowed_shortfall = quoted_amount
            .checked_mul(max_slippage_bps as i128)
            .ok_or(EscrowError::ArithmeticError)?
            / 10_000;
        let tolerance_floor = quoted_amount
            .checked_sub(max_allowed_shortfall)
            .ok_or(EscrowError::ArithmeticError)?;
        let effective_min_dest = if min_dest_amount > tolerance_floor {
            min_dest_amount
        } else {
            tolerance_floor
        };

        let settlement_token_client = token::Client::new(&env, &settlement_token);
        let contract_address = env.current_contract_address();
        let balance_before = settlement_token_client.balance(&contract_address);

        router_client.swap_exact_in(
            &buyer,
            &contract_address,
            &source_token,
            &settlement_token,
            &source_amount,
            &effective_min_dest,
        );

        // Never trust the router's self-reported return value: verify the
        // escrow contract's own settlement-token balance actually increased
        // by the amount it claims, so a misconfigured or malicious router
        // can't inflate the recorded order amount against the shared escrow
        // balance.
        let balance_after = settlement_token_client.balance(&contract_address);
        let dest_received = balance_after
            .checked_sub(balance_before)
            .ok_or(EscrowError::ArithmeticError)?;

        if dest_received < effective_min_dest {
            return Err(EscrowError::SlippageToleranceExceeded);
        }

        let fee_collector: Address = instance_storage
            .get(&DataKey::FeeCollector)
            .ok_or(EscrowError::ContractNotInitialized)?;

        let fee_rate_bps: u32 = instance_storage
            .get(&DataKey::FeeRateBps)
            .unwrap_or(DEFAULT_FEE_RATE_BPS);
        let fee = dest_received
            .checked_mul(fee_rate_bps as i128)
            .ok_or(EscrowError::ArithmeticError)?
            / 10_000;
        let net_amount = dest_received
            .checked_sub(fee)
            .ok_or(EscrowError::ArithmeticError)?;

        token::Client::new(&env, &settlement_token).transfer(
            &env.current_contract_address(),
            &fee_collector,
            &fee,
        );

        let order_id = record_new_order(
            &env,
            buyer,
            farmer,
            settlement_token,
            net_amount,
            dest_received,
        );

        Ok(order_id)
    }

    pub fn set_path_payment_router(
        env: Env,
        admin: Address,
        router: Address,
    ) -> Result<(), EscrowError> {
        admin.require_auth();
        require_governed_caller(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::PathPaymentRouter, &router);
        Ok(())
    }

    pub fn set_max_slippage_bps(
        env: Env,
        admin: Address,
        max_slippage_bps: u32,
    ) -> Result<(), EscrowError> {
        admin.require_auth();
        // Issue #754 audit: previously a plain admin-only check, meaning the
        // raw admin retained unilateral power over this parameter even after
        // governance was configured — inconsistent with every other
        // governed setter in this contract. Now governance-gated the same
        // way (admin-only fallback while unset, so nothing changes for a
        // deployment that never configures governance).
        require_governed_caller(&env, &admin)?;
        if max_slippage_bps > 10_000 {
            return Err(EscrowError::InvalidSlippageTolerance);
        }
        env.storage()
            .instance()
            .set(&DataKey::MaxSlippageBps, &max_slippage_bps);
        Ok(())
    }

    pub fn get_max_slippage_bps(env: Env) -> u32 {
        read_max_slippage_bps(&env)
    }

    /// Configures the on-chain reputation registry (Issue #592). Once set, every
    /// `confirm_receipt` and `resolve_dispute` call reports its outcome to the
    /// registry so the farmer's `reputation_score` there stays in sync. Optional:
    /// if unset, the escrow behaves exactly as before and reputation is not tracked.
    pub fn set_registry_contract(
        env: Env,
        admin: Address,
        registry: Address,
    ) -> Result<(), EscrowError> {
        admin.require_auth();
        // Issue #754 audit: governance-gated for the same consistency reason
        // as `set_max_slippage_bps` (admin-only fallback while governance is
        // unset, so existing deployments/tests are unaffected).
        require_governed_caller(&env, &admin)?;
        env.storage()
            .instance()
            .set(&DataKey::RegistryContract, &registry);
        Ok(())
    }

    pub fn get_registry_contract(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::RegistryContract)
    }

    /// Set (or update) the independent attester role (Issue #652). Admin-only.
    /// The attester must co-sign `mark_delivered` so a farmer can no longer
    /// unilaterally self-attest delivery and cut off the buyer's automatic
    /// refund-on-expiry path (the same self-rug exploit class fixed in
    /// `production_escrow` via `set_attester`/`mark_harvest`).
    pub fn set_attester(
        env: Env,
        admin_caller: Address,
        attester: Address,
    ) -> Result<(), EscrowError> {
        admin_caller.require_auth();
        // Issue #754 audit: this was still a plain admin-only check, which
        // left the raw admin key able to unilaterally neutralize the
        // anti-self-rug protection (repoint the attester to an address it
        // also controls, then collude with the farmer to fake delivery on
        // every order) even after governance was configured for every other
        // security-relevant parameter on this contract. Governance-gated the
        // same way now (admin-only fallback while governance is unset, so
        // existing deployments/tests are unaffected).
        require_governed_caller(&env, &admin_caller)?;
        env.storage().instance().set(&DataKey::Attester, &attester);
        Ok(())
    }

    pub fn get_attester(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Attester)
    }

    /// Requires independent attester co-signature (Issue #652) to prevent the
    /// farmer self-attest exploit: previously `mark_delivered` needed only the
    /// farmer's own signature, letting a farmer immediately cut off the
    /// buyer's automatic `refund_expired_order` escape hatch for an order that
    /// was never actually delivered.
    pub fn mark_delivered(
        env: Env,
        farmer: Address,
        attester_caller: Address,
        order_id: u64,
    ) -> Result<(), EscrowError> {
        farmer.require_auth();
        attester_caller.require_auth();
        require_not_paused(&env)?;

        let attester_addr = read_attester(&env)?;
        if attester_caller != attester_addr {
            return Err(EscrowError::NotAttester);
        }

        let mut order = read_order(&env, order_id)?;

        if order.farmer != farmer {
            return Err(EscrowError::NotFarmer);
        }
        if order.status != OrderStatus::Pending || order.delivery_timestamp > 0 {
            return Err(EscrowError::OrderNotPending);
        }

        let delivery_timestamp = env.ledger().timestamp();
        order.delivery_timestamp = delivery_timestamp;

        write_order(&env, order_id, &order);

        env.events().publish(
            (symbol_short!("order"), symbol_short!("delivered")),
            (order_id, farmer, order.buyer, delivery_timestamp),
        );

        Ok(())
    }

    pub fn confirm_receipt(env: Env, buyer: Address, order_id: u64) -> Result<(), EscrowError> {
        buyer.require_auth();
        require_not_paused(&env)?;

        let mut order = read_order(&env, order_id)?;

        if order.buyer != buyer {
            return Err(EscrowError::NotBuyer);
        }
        if order.status != OrderStatus::Pending {
            return Err(EscrowError::OrderNotPending);
        }

        // Issue #848: Complete state write BEFORE token transfer (CEI pattern)
        order.status = OrderStatus::Completed;
        write_order(&env, order_id, &order);

        // Issue #848: Token transfer happens LAST, after state is finalized
        token::Client::new(&env, &order.token).transfer(
            &env.current_contract_address(),
            &order.farmer,
            &order.amount,
        );

        report_reputation_outcome(&env, &order.farmer, None);

        env.events().publish(
            (symbol_short!("order"), symbol_short!("confirmed")),
            (order_id, order.buyer, order.farmer),
        );

        Ok(())
    }

    pub fn refund_expired_order(
        env: Env,
        caller: Address,
        order_id: u64,
    ) -> Result<(), EscrowError> {
        caller.require_auth();
        require_not_paused(&env)?;
        let mut order = read_order(&env, order_id)?;
        if order.buyer != caller {
            return Err(EscrowError::NotBuyer);
        }

        if order.status != OrderStatus::Pending {
            return Err(EscrowError::OrderNotPending);
        }

        if order.delivery_timestamp != 0 {
            return Err(EscrowError::OrderNotDelivered);
        }

        if env.ledger().timestamp() <= order.timestamp + NINETY_SIX_HOURS_IN_SECONDS {
            return Err(EscrowError::OrderNotExpired);
        }

        // Issue #848: Complete state write BEFORE token transfer (CEI pattern)
        order.status = OrderStatus::Refunded;
        write_order(&env, order_id, &order);

        // Issue #848: Token transfer happens LAST, after state is finalized
        token::Client::new(&env, &order.token).transfer(
            &env.current_contract_address(),
            &order.buyer,
            &order.amount,
        );

        env.events().publish(
            (symbol_short!("order"), symbol_short!("refunded")),
            (order_id, order.buyer),
        );

        Ok(())
    }

    pub fn refund_expired_orders(
        env: Env,
        caller: Address,
        order_ids: Vec<u64>,
    ) -> Result<(), EscrowError> {
        caller.require_auth();
        // Issue #754 audit: the singular `refund_expired_order` already
        // enforced this; the batch variant didn't, an inconsistency that let
        // funds keep moving through the batch path during an active pause.
        require_not_paused(&env)?;
        let storage = env.storage().persistent();
        let current_time = env.ledger().timestamp();

        // Issue #848: Collect all valid refunds and complete ALL state writes BEFORE any transfers (CEI pattern)
        let mut refunds: Vec<(u64, Address, Address, i128)> = Vec::new(&env);

        for order_id in order_ids.iter() {
            let key = DataKey::Order(order_id);
            let mut order: Order = match storage.get(&key) {
                Some(o) => o,
                None => continue,
            };

            if order.buyer != caller {
                continue;
            }

            if order.status != OrderStatus::Pending {
                continue;
            }

            if order.delivery_timestamp != 0 {
                continue;
            }

            if current_time <= order.timestamp + NINETY_SIX_HOURS_IN_SECONDS {
                continue;
            }

            // Update state
            order.status = OrderStatus::Refunded;
            storage.set(&key, &order);
            storage.extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);

            // Record refund for later execution
            refunds.push_back((
                order_id,
                order.buyer.clone(),
                order.token.clone(),
                order.amount,
            ));
        }

        // Issue #848: ALL token transfers happen LAST, after all state is finalized
        for refund in refunds.iter() {
            let (order_id, buyer, token, amount) = refund;
            token::Client::new(&env, &token).transfer(
                &env.current_contract_address(),
                &buyer,
                &amount,
            );

            env.events().publish(
                (symbol_short!("order"), symbol_short!("refunded")),
                (order_id, buyer),
            );
        }

        Ok(())
    }

    /// Buyer-initiated order cooling-off window (Issue #653). Lets a buyer who
    /// fat-fingered a quantity or changed their mind undo the transaction
    /// within `CANCEL_WINDOW_SECONDS` of creation, instead of being locked in
    /// for the full 96-hour `refund_expired_order` window.
    ///
    /// Fee-refund semantics: `order.amount` is the *net* amount held in
    /// escrow (the platform fee was already transferred to the fee collector
    /// atomically at `create_order` time). `cancel_order` refunds this net
    /// amount only — the fee is not refunded, matching the existing
    /// `refund_expired_order`/`refund_expired_orders` behavior for the same
    /// reason (the fee has already left the contract).
    pub fn cancel_order(env: Env, buyer: Address, order_id: u64) -> Result<(), EscrowError> {
        buyer.require_auth();
        require_not_paused(&env)?;

        let mut order = read_order(&env, order_id)?;
        if order.buyer != buyer {
            return Err(EscrowError::NotBuyer);
        }
        if order.status != OrderStatus::Pending {
            return Err(EscrowError::OrderNotPending);
        }
        if order.delivery_timestamp != 0 {
            return Err(EscrowError::OrderNotDelivered);
        }
        if env.ledger().timestamp() > order.timestamp + CANCEL_WINDOW_SECONDS {
            return Err(EscrowError::CancelWindowClosed);
        }

        // Issue #848: Complete state write BEFORE token transfer (CEI pattern)
        order.status = OrderStatus::Refunded;
        write_order(&env, order_id, &order);

        // Issue #848: Token transfer happens LAST, after state is finalized
        token::Client::new(&env, &order.token).transfer(
            &env.current_contract_address(),
            &order.buyer,
            &order.amount,
        );

        env.events().publish(
            (symbol_short!("order"), symbol_short!("cancelled")),
            (order_id, order.buyer),
        );

        Ok(())
    }

    // ── Multi-party split orders (Issue #654) ─────────────────────────────
    // Several co-buyers pool independently-funded shares into a single
    // escrow record for one delivery — e.g. three neighbors splitting one
    // bulk sack of grain. Distinct from group-order aggregation, which pools
    // separate orders toward a farmer's target quantity rather than pooling
    // contributions into one escrow record.

    /// Registers a new split order. `initiator` must be one of the listed
    /// `co_buyers` (whichever neighbor proposes the split); `shares[i]` is
    /// `co_buyers[i]`'s pledged contribution. No funds move yet — each
    /// co-buyer funds their own share independently via `fund_split_order`.
    pub fn create_split_order(
        env: Env,
        initiator: Address,
        farmer: Address,
        token: Address,
        co_buyers: Vec<Address>,
        shares: Vec<i128>,
    ) -> Result<u64, EscrowError> {
        initiator.require_auth();
        require_not_paused(&env)?;

        if co_buyers.len() < 2 {
            return Err(EscrowError::EmptyCoBuyerList);
        }
        if co_buyers.len() != shares.len() {
            return Err(EscrowError::SplitSharesMustSumToTotal);
        }

        let instance_storage = env.storage().instance();
        let supported_tokens: Vec<Address> = instance_storage
            .get(&DataKey::SupportedTokens)
            .ok_or(EscrowError::ContractNotInitialized)?;
        if !supported_tokens.contains(&token) {
            return Err(EscrowError::UnsupportedToken);
        }

        let mut shares_map: Map<Address, i128> = Map::new(&env);
        let mut total_amount: i128 = 0;
        let mut initiator_included = false;
        for i in 0..co_buyers.len() {
            let co_buyer = co_buyers.get(i).unwrap();
            let share = shares.get(i).unwrap();
            if co_buyer == farmer {
                return Err(EscrowError::BuyerCannotEqualFarmer);
            }
            if share <= 0 {
                return Err(EscrowError::AmountMustBePositive);
            }
            if shares_map.contains_key(co_buyer.clone()) {
                return Err(EscrowError::AlreadyContributed);
            }
            if co_buyer == initiator {
                initiator_included = true;
            }
            shares_map.set(co_buyer.clone(), share);
            total_amount = total_amount
                .checked_add(share)
                .ok_or(EscrowError::ArithmeticError)?;
        }
        if !initiator_included {
            return Err(EscrowError::NotCoBuyer);
        }

        let order_id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::SplitOrderCount)
            .unwrap_or(0u64)
            + 1;
        env.storage()
            .instance()
            .set(&DataKey::SplitOrderCount, &order_id);

        let order = SplitOrder {
            farmer: farmer.clone(),
            token: token.clone(),
            total_amount,
            co_buyers: co_buyers.clone(),
            shares: shares_map,
            funded: Map::new(&env),
            confirmed: Map::new(&env),
            funded_count: 0,
            confirmed_count: 0,
            confirmed_value: 0,
            net_amount: 0,
            timestamp: env.ledger().timestamp(),
            delivery_timestamp: 0,
            status: SplitOrderStatus::Funding,
        };
        write_split_order(&env, order_id, &order);

        env.events().publish(
            (symbol_short!("split"), symbol_short!("created")),
            (order_id, farmer, token, total_amount),
        );

        Ok(order_id)
    }

    /// A listed co-buyer funds their own pledged share. Once every co-buyer
    /// has funded, the order becomes `Active`: the platform fee is taken
    /// once from the full pool and the remainder stays escrowed for the
    /// farmer's eventual payout.
    pub fn fund_split_order(env: Env, co_buyer: Address, order_id: u64) -> Result<(), EscrowError> {
        co_buyer.require_auth();
        require_not_paused(&env)?;

        let mut order = read_split_order(&env, order_id)?;
        if order.status != SplitOrderStatus::Funding {
            return Err(EscrowError::SplitOrderAlreadyFunded);
        }
        let share = order
            .shares
            .get(co_buyer.clone())
            .ok_or(EscrowError::NotCoBuyer)?;
        if order.funded.get(co_buyer.clone()).unwrap_or(false) {
            return Err(EscrowError::AlreadyContributed);
        }

        let token_client = token::Client::new(&env, &order.token);
        token_client.transfer(&co_buyer, &env.current_contract_address(), &share);

        order.funded.set(co_buyer.clone(), true);
        order.funded_count += 1;

        if order.funded_count == order.co_buyers.len() {
            let fee_collector: Address = env
                .storage()
                .instance()
                .get(&DataKey::FeeCollector)
                .ok_or(EscrowError::ContractNotInitialized)?;
            let fee_rate_bps: u32 = env
                .storage()
                .instance()
                .get(&DataKey::FeeRateBps)
                .unwrap_or(DEFAULT_FEE_RATE_BPS);
            let fee = order
                .total_amount
                .checked_mul(fee_rate_bps as i128)
                .ok_or(EscrowError::ArithmeticError)?
                / 10_000;
            let net_amount = order
                .total_amount
                .checked_sub(fee)
                .ok_or(EscrowError::ArithmeticError)?;
            if fee > 0 {
                token_client.transfer(&env.current_contract_address(), &fee_collector, &fee);
            }
            order.net_amount = net_amount;
            order.status = SplitOrderStatus::Active;

            env.events().publish(
                (symbol_short!("split"), symbol_short!("active")),
                (order_id, net_amount),
            );
        }

        write_split_order(&env, order_id, &order);

        env.events().publish(
            (symbol_short!("split"), symbol_short!("funded")),
            (order_id, co_buyer, share),
        );

        Ok(())
    }

    pub fn mark_split_delivered(
        env: Env,
        farmer: Address,
        order_id: u64,
    ) -> Result<(), EscrowError> {
        farmer.require_auth();

        let mut order = read_split_order(&env, order_id)?;
        if order.farmer != farmer {
            return Err(EscrowError::NotFarmer);
        }
        if order.status != SplitOrderStatus::Active || order.delivery_timestamp > 0 {
            return Err(EscrowError::SplitOrderNotFullyFunded);
        }

        order.delivery_timestamp = env.ledger().timestamp();
        write_split_order(&env, order_id, &order);

        env.events().publish(
            (symbol_short!("split"), symbol_short!("delivrd")),
            (order_id, farmer),
        );

        Ok(())
    }

    /// A co-buyer confirms receipt. Payout to the farmer fires once either a
    /// strict majority-by-value of co-buyers have confirmed, or every
    /// co-buyer has (unanimous) — whichever threshold is reached first.
    pub fn confirm_split_receipt(
        env: Env,
        co_buyer: Address,
        order_id: u64,
    ) -> Result<(), EscrowError> {
        co_buyer.require_auth();
        require_not_paused(&env)?;

        let mut order = read_split_order(&env, order_id)?;
        if order.status != SplitOrderStatus::Active {
            return Err(EscrowError::SplitOrderNotFullyFunded);
        }
        let share = order
            .shares
            .get(co_buyer.clone())
            .ok_or(EscrowError::NotCoBuyer)?;
        if order.confirmed.get(co_buyer.clone()).unwrap_or(false) {
            return Err(EscrowError::AlreadyConfirmed);
        }

        order.confirmed.set(co_buyer.clone(), true);
        order.confirmed_count += 1;
        order.confirmed_value = order
            .confirmed_value
            .checked_add(share)
            .ok_or(EscrowError::ArithmeticError)?;

        let majority_by_value =
            order.confirmed_value.checked_mul(2).unwrap_or(i128::MAX) > order.total_amount;
        let unanimous = order.confirmed_count == order.co_buyers.len();

        if majority_by_value || unanimous {
            order.status = SplitOrderStatus::Completed;
            token::Client::new(&env, &order.token).transfer(
                &env.current_contract_address(),
                &order.farmer,
                &order.net_amount,
            );
            env.events().publish(
                (symbol_short!("split"), symbol_short!("complete")),
                (order_id, order.farmer.clone(), order.net_amount),
            );
        }

        write_split_order(&env, order_id, &order);

        env.events().publish(
            (symbol_short!("split"), symbol_short!("confirm")),
            (order_id, co_buyer),
        );

        Ok(())
    }

    pub fn open_split_dispute(
        env: Env,
        opened_by: Address,
        order_id: u64,
        reason: String,
        evidence_hash: String,
    ) -> Result<(), EscrowError> {
        opened_by.require_auth();
        require_not_paused(&env)?;

        let mut order = read_split_order(&env, order_id)?;
        if order.status != SplitOrderStatus::Active {
            return Err(EscrowError::SplitOrderNotFullyFunded);
        }
        let is_co_buyer = order.shares.contains_key(opened_by.clone());
        if !is_co_buyer && opened_by != order.farmer {
            return Err(EscrowError::NotOrderParticipant);
        }
        if env
            .storage()
            .persistent()
            .has(&DataKey::SplitOrderDispute(order_id))
        {
            return Err(EscrowError::DisputeAlreadyExists);
        }

        order.status = SplitOrderStatus::Disputed;
        write_split_order(&env, order_id, &order);

        let dispute = Dispute {
            order_id,
            opened_by: opened_by.clone(),
            reason,
            evidence_hash,
            timestamp: env.ledger().timestamp(),
            resolved: false,
        };
        write_split_dispute(&env, order_id, &dispute);

        env.events().publish(
            (symbol_short!("split"), symbol_short!("disputed")),
            (order_id, opened_by),
        );

        Ok(())
    }

    /// Admin resolves a disputed split order. `Refund` splits `net_amount`
    /// pro-rata back to each contributor (by their original share of
    /// `total_amount`); `Release` pays the farmer in full; `Split(bps)`
    /// divides `net_amount` between a pro-rata refund pool and the farmer.
    pub fn resolve_split_dispute(
        env: Env,
        admin_caller: Address,
        order_id: u64,
        resolution: DisputeResolution,
    ) -> Result<(), EscrowError> {
        // Emergency pause freezes all fund movement, dispute resolution included.
        require_not_paused(&env)?;
        admin_caller.require_auth();
        let stored_admin = read_admin(&env)?;
        if admin_caller != stored_admin {
            return Err(EscrowError::NotAdmin);
        }

        let mut order = read_split_order(&env, order_id)?;
        if order.status != SplitOrderStatus::Disputed {
            return Err(EscrowError::SplitOrderNotDisputed);
        }
        let mut dispute = read_split_dispute(&env, order_id)?;
        if dispute.resolved {
            return Err(EscrowError::SplitOrderAlreadyDisputed);
        }

        match resolution.clone() {
            DisputeResolution::Refund => {
                refund_split_order_pro_rata(&env, &order, order.net_amount)?;
                order.status = SplitOrderStatus::Refunded;
            }
            DisputeResolution::Release => {
                token::Client::new(&env, &order.token).transfer(
                    &env.current_contract_address(),
                    &order.farmer,
                    &order.net_amount,
                );
                order.status = SplitOrderStatus::Completed;
            }
            DisputeResolution::Split(buyer_share_bps) => {
                if buyer_share_bps > 10_000 {
                    return Err(EscrowError::InvalidSplitRatio);
                }
                let refund_pool = order
                    .net_amount
                    .checked_mul(buyer_share_bps as i128)
                    .ok_or(EscrowError::ArithmeticError)?
                    / 10_000;
                let release_amount = order
                    .net_amount
                    .checked_sub(refund_pool)
                    .ok_or(EscrowError::ArithmeticError)?;
                refund_split_order_pro_rata(&env, &order, refund_pool)?;
                if release_amount > 0 {
                    token::Client::new(&env, &order.token).transfer(
                        &env.current_contract_address(),
                        &order.farmer,
                        &release_amount,
                    );
                }
                order.status = SplitOrderStatus::Completed;
            }
        }

        dispute.resolved = true;
        write_split_order(&env, order_id, &order);
        write_split_dispute(&env, order_id, &dispute);

        env.events().publish(
            (symbol_short!("split"), symbol_short!("resolved")),
            (order_id, resolution),
        );

        Ok(())
    }

    pub fn get_split_order(env: Env, order_id: u64) -> Result<SplitOrder, EscrowError> {
        read_split_order(&env, order_id)
    }

    pub fn open_dispute(
        env: Env,
        opened_by: Address,
        order_id: u64,
        reason: String,
        evidence_hash: String,
    ) -> Result<(), EscrowError> {
        opened_by.require_auth();
        require_not_paused(&env)?;

        let mut order = read_order(&env, order_id)?;
        if order.status != OrderStatus::Pending {
            return Err(EscrowError::OrderNotPending);
        }
        if opened_by != order.buyer && opened_by != order.farmer {
            return Err(EscrowError::NotOrderParticipant);
        }
        if env.storage().persistent().has(&DataKey::Dispute(order_id)) {
            return Err(EscrowError::DisputeAlreadyExists);
        }

        order.status = OrderStatus::Disputed;
        write_order(&env, order_id, &order);

        let dispute = Dispute {
            order_id,
            opened_by: opened_by.clone(),
            reason,
            evidence_hash,
            timestamp: env.ledger().timestamp(),
            resolved: false,
        };
        write_dispute(&env, order_id, &dispute);

        env.events().publish(
            (symbol_short!("order"), symbol_short!("disputed")),
            (order_id, opened_by, order.buyer, order.farmer),
        );

        Ok(())
    }

    pub fn resolve_dispute(
        env: Env,
        admin: Address,
        order_id: u64,
        resolution: DisputeResolution,
    ) -> Result<(), EscrowError> {
        // Emergency pause freezes all fund movement, dispute resolution included.
        require_not_paused(&env)?;
        admin.require_auth();

        let stored_admin = read_admin(&env)?;
        if admin != stored_admin {
            return Err(EscrowError::NotAdmin);
        }

        let order = read_order(&env, order_id)?;
        if order.status != OrderStatus::Disputed {
            return Err(EscrowError::OrderNotDisputed);
        }

        let dispute = read_dispute(&env, order_id)?;
        if dispute.resolved {
            return Err(EscrowError::OrderNotDisputed);
        }

        resolve_escrow_dispute_internal(&env, order_id, resolution)
    }

    // ── Arbitrator pool dispute resolution (Issue #652 drift fix) ────────────
    // Ported from production_escrow's arbitrator-voting design so the two
    // contracts no longer diverge on dispute-resolution capability: an
    // admin-configured pool of arbitrators can vote to resolve a dispute once
    // quorum is reached, as an alternative to single-admin `resolve_dispute`.

    pub fn set_arbitrators(
        env: Env,
        admin_caller: Address,
        arbitrators: Vec<Address>,
        quorum: u32,
    ) -> Result<(), EscrowError> {
        admin_caller.require_auth();
        let stored_admin = read_admin(&env)?;
        if admin_caller != stored_admin {
            return Err(EscrowError::NotAdmin);
        }
        if quorum == 0 || quorum > arbitrators.len() {
            return Err(EscrowError::InvalidSplitRatio);
        }
        // Issue #1245: unique arbitrator addresses only. Because quorum is
        // tallied by iterating the configured vector, a repeated address would
        // otherwise let one stored vote count multiple times.
        for i in 0..arbitrators.len() {
            for j in (i + 1)..arbitrators.len() {
                if arbitrators.get(i) == arbitrators.get(j) {
                    return Err(EscrowError::DuplicateArbitrator);
                }
            }
        }
        env.storage()
            .instance()
            .set(&DataKey::Arbitrators, &arbitrators);
        env.storage().instance().set(&DataKey::Quorum, &quorum);
        Ok(())
    }

    pub fn get_arbitrators(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::Arbitrators)
            .unwrap_or_else(|| Vec::new(&env))
    }

    pub fn get_quorum(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Quorum).unwrap_or(0)
    }

    pub fn vote_to_resolve(
        env: Env,
        arbitrator: Address,
        order_id: u64,
        resolution: DisputeResolution,
    ) -> Result<(), EscrowError> {
        // Emergency pause freezes all fund movement, dispute resolution included.
        require_not_paused(&env)?;
        arbitrator.require_auth();

        let arbitrators: Vec<Address> = env
            .storage()
            .instance()
            .get(&DataKey::Arbitrators)
            .ok_or(EscrowError::ArbitrationNotConfigured)?;

        let is_valid_arbitrator = arbitrators.iter().any(|a| a == arbitrator);
        if !is_valid_arbitrator {
            return Err(EscrowError::ArbitratorNotFound);
        }

        let order = read_order(&env, order_id)?;
        if order.status != OrderStatus::Disputed {
            return Err(EscrowError::OrderNotDisputed);
        }

        // Issue #1245: a vote is immutable once cast. Re-voting — whether to
        // change one's mind or replay an earlier vote — is rejected; the
        // recorded resolution is the one that counts toward quorum.
        let vote_key = DataKey::ArbitratorVote(order_id, arbitrator.clone());
        if env.storage().persistent().has(&vote_key) {
            return Err(EscrowError::AlreadyVoted);
        }

        env.storage().persistent().set(&vote_key, &resolution);

        // Issue #1245: tally only votes that match *this* proposed resolution.
        // Conflicting votes therefore cannot combine to satisfy quorum and the
        // outcome is independent of vote ordering. Each unique arbitrator
        // contributes at most one vote (enforced by unique configuration).
        let quorum: u32 = env.storage().instance().get(&DataKey::Quorum).unwrap_or(0);
        let mut matching_votes: u32 = 0;
        for a in arbitrators.iter() {
            if let Some(vote) = env
                .storage()
                .persistent()
                .get::<_, DisputeResolution>(&DataKey::ArbitratorVote(order_id, a))
            {
                if vote == resolution {
                    matching_votes += 1;
                }
            }
        }

        if matching_votes >= quorum {
            resolve_escrow_dispute_internal(&env, order_id, resolution)?;
        }

        Ok(())
    }

    // ── Governance-gated parameter setters (Issue #660) ──────────────────────
    // This legacy contract previously hardcoded its 3% fee directly in
    // create_order with no setter at all. These setters expose the fee rate
    // and token whitelist as configurable parameters, gated the same way as
    // production_escrow: the governance contract once configured, admin-only
    // fallback until then.

    /// Set (or update) the governance contract address. Admin-only for the
    /// initial bootstrap while no governance is configured (Issue #680); once
    /// set, only the governance contract itself can re-point this, so the raw
    /// admin key can no longer unilaterally seize control back. `governance`
    /// must be a live contract implementing the expected interface — this is
    /// checked via a known view-function call before it's accepted.
    pub fn set_governance_contract(
        env: Env,
        admin_caller: Address,
        governance: Address,
    ) -> Result<(), EscrowError> {
        admin_caller.require_auth();
        require_governed_caller(&env, &admin_caller)?;
        governance_client::verify(&env, &governance)
            .map_err(|_| EscrowError::InvalidGovernanceContract)?;
        env.storage()
            .instance()
            .set(&DataKey::GovernanceContract, &governance);
        Ok(())
    }

    /// Update the fee rate (basis points) and fee collector. Governance-gated
    /// once a governance contract is configured (Issue #660).
    pub fn set_fee_config(
        env: Env,
        admin_caller: Address,
        fee_collector: Address,
        fee_rate_bps: u32,
    ) -> Result<(), EscrowError> {
        admin_caller.require_auth();
        require_governed_caller(&env, &admin_caller)?;
        if fee_rate_bps > 10_000 {
            return Err(EscrowError::FeeRateTooHigh);
        }
        env.storage()
            .instance()
            .set(&DataKey::FeeCollector, &fee_collector);
        env.storage()
            .instance()
            .set(&DataKey::FeeRateBps, &fee_rate_bps);
        Ok(())
    }

    /// Update the supported token whitelist. Governance-gated once a
    /// governance contract is configured (Issue #660).
    pub fn set_supported_tokens(
        env: Env,
        admin_caller: Address,
        supported_tokens: Vec<Address>,
    ) -> Result<(), EscrowError> {
        admin_caller.require_auth();
        require_governed_caller(&env, &admin_caller)?;
        if supported_tokens.len() < 2 {
            return Err(EscrowError::MustSupportTwoTokens);
        }
        env.storage()
            .instance()
            .set(&DataKey::SupportedTokens, &supported_tokens);
        Ok(())
    }

    pub fn get_fee_rate_bps(env: Env) -> u32 {
        env.storage()
            .instance()
            .get(&DataKey::FeeRateBps)
            .unwrap_or(DEFAULT_FEE_RATE_BPS)
    }

    pub fn get_governance_contract(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::GovernanceContract)
    }

    /// Issue #1287: read-only getter for verifying on-chain path payment router wiring.
    pub fn get_path_payment_router(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::PathPaymentRouter)
    }

    /// Returns all order IDs for `buyer` from the legacy unbounded vector.
    /// Kept for backward compatibility; prefer `get_orders_by_buyer_page` for
    /// any account with large history.
    pub fn get_orders_by_buyer(env: Env, buyer: Address) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::BuyerOrders(buyer))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Issue #1573: bounded, paged view of a buyer's order history.
    ///
    /// Returns at most `limit` order IDs starting at index `start` from the
    /// new indexed store. `limit` is capped at `MAX_PAGE_SIZE` (50);
    /// a larger value returns an error. `start >= BuyerOrderCount` returns an
    /// empty page. After `migrate_order_indexes` runs for this buyer,
    /// this supersedes `get_orders_by_buyer`.
    pub fn get_orders_by_buyer_page(
        env: Env,
        buyer: Address,
        start: u64,
        limit: u32,
    ) -> Result<Vec<u64>, EscrowError> {
        const MAX_PAGE_SIZE: u32 = 50;
        if limit > MAX_PAGE_SIZE {
            return Err(EscrowError::AmountMustBePositive);
        }
        let count: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::BuyerOrderCount(buyer.clone()))
            .unwrap_or(0);
        let mut result = Vec::new(&env);
        let end = start.saturating_add(limit as u64).min(count);
        for i in start..end {
            if let Some(order_id) = env
                .storage()
                .persistent()
                .get::<_, u64>(&DataKey::BuyerOrderAt(buyer.clone(), i))
            {
                result.push_back(order_id);
            }
        }
        Ok(result)
    }

    pub fn get_orders_by_farmer(env: Env, farmer: Address) -> Vec<u64> {
        env.storage()
            .persistent()
            .get(&DataKey::FarmerOrders(farmer))
            .unwrap_or_else(|| Vec::new(&env))
    }

    /// Issue #1573: bounded, paged view of a farmer's order history.
    ///
    /// Identical pagination semantics to `get_orders_by_buyer_page`.
    /// After `migrate_order_indexes` runs for this farmer, supersedes
    /// `get_orders_by_farmer`.
    pub fn get_orders_by_farmer_page(
        env: Env,
        farmer: Address,
        start: u64,
        limit: u32,
    ) -> Result<Vec<u64>, EscrowError> {
        const MAX_PAGE_SIZE: u32 = 50;
        if limit > MAX_PAGE_SIZE {
            return Err(EscrowError::AmountMustBePositive);
        }
        let count: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::FarmerOrderCount(farmer.clone()))
            .unwrap_or(0);
        let mut result = Vec::new(&env);
        let end = start.saturating_add(limit as u64).min(count);
        for i in start..end {
            if let Some(order_id) = env
                .storage()
                .persistent()
                .get::<_, u64>(&DataKey::FarmerOrderAt(farmer.clone(), i))
            {
                result.push_back(order_id);
            }
        }
        Ok(result)
    }

    /// Issue #1573: migrate a single account's legacy `BuyerOrders` or
    /// `FarmerOrders` unbounded vector into the new bounded indexed keys.
    ///
    /// `is_buyer`: `true` migrates `BuyerOrders(account)`;
    ///             `false` migrates `FarmerOrders(account)`.
    ///
    /// Migration is idempotent: once the migration-done marker is set for an
    /// account, calling again is a no-op. The indexed keys are written
    /// starting from index 0 (the account may have new-path orders already
    /// appended if they placed orders after the upgrade). After migration the
    /// `start_index` returned is the number of legacy entries migrated
    /// (which also equals the number of new-path entries that existed before
    /// migration, since those are written to `BuyerOrderAt(account, N+legacy_i)`
    /// — wait: legacy orders must be prepended before new ones for history to
    /// be contiguous and ordered).
    ///
    /// **Note:** Because new-path orders are appended from index 0 onwards,
    /// full migration preserves the insertion order: legacy vector entries
    /// come first (chronologically), new-path entries follow. If migration
    /// runs BEFORE the first new-path order, the final indexed store matches
    /// the legacy vector exactly.
    ///
    /// The migration is governance-gated (admin-only before governance is set)
    /// and must run while `is_paused()`, matching the upgrade sequencing in
    /// `docs/CONTRACT_UPGRADES.md`.
    pub fn migrate_order_indexes(
        env: Env,
        caller: Address,
        account: Address,
        is_buyer: bool,
    ) -> Result<u64, EscrowError> {
        caller.require_auth();
        require_governed_caller(&env, &caller)?;

        let (vec_key, count_key, done_key) = if is_buyer {
            (
                DataKey::BuyerOrders(account.clone()),
                DataKey::BuyerOrderCount(account.clone()),
                DataKey::BuyerOrderMigrationDone(account.clone()),
            )
        } else {
            (
                DataKey::FarmerOrders(account.clone()),
                DataKey::FarmerOrderCount(account.clone()),
                DataKey::FarmerOrderMigrationDone(account.clone()),
            )
        };

        // Idempotency: skip if already migrated.
        if env
            .storage()
            .persistent()
            .get::<_, bool>(&done_key)
            .unwrap_or(false)
        {
            return Ok(0);
        }

        let legacy_vec: Vec<u64> = env
            .storage()
            .persistent()
            .get(&vec_key)
            .unwrap_or_else(|| Vec::new(&env));

        let legacy_len = legacy_vec.len();
        if legacy_len == 0 {
            env.storage().persistent().set(&done_key, &true);
            return Ok(0);
        }

        // Current count in the new indexed store (new-path orders placed
        // after the upgrade but before this migration).
        let new_path_count: u64 = env
            .storage()
            .persistent()
            .get(&count_key)
            .unwrap_or(0);

        // Shift existing new-path entries up by legacy_len to make room.
        // Iterate in reverse to avoid overwriting entries that haven't been
        // shifted yet.
        for i in (0..new_path_count).rev() {
            let order_id: u64 = env
                .storage()
                .persistent()
                .get(&(if is_buyer {
                    DataKey::BuyerOrderAt(account.clone(), i)
                } else {
                    DataKey::FarmerOrderAt(account.clone(), i)
                }))
                .unwrap_or(0);
            let new_idx = i + legacy_len as u64;
            if is_buyer {
                env.storage().persistent().set(
                    &DataKey::BuyerOrderAt(account.clone(), new_idx),
                    &order_id,
                );
            } else {
                env.storage().persistent().set(
                    &DataKey::FarmerOrderAt(account.clone(), new_idx),
                    &order_id,
                );
            }
        }

        // Write legacy entries at the front (indexes 0..legacy_len).
        for i in 0..legacy_len {
            let order_id = legacy_vec.get(i).unwrap_or(0);
            if is_buyer {
                env.storage().persistent().set(
                    &DataKey::BuyerOrderAt(account.clone(), i as u64),
                    &order_id,
                );
            } else {
                env.storage().persistent().set(
                    &DataKey::FarmerOrderAt(account.clone(), i as u64),
                    &order_id,
                );
            }
        }

        // Update total count.
        let total = legacy_len as u64 + new_path_count;
        env.storage().persistent().set(&count_key, &total);

        // Mark done so a replay is a no-op.
        env.storage().persistent().set(&done_key, &true);

        env.events().publish(
            (symbol_short!("order"), symbol_short!("idx_mig")),
            (account, is_buyer, legacy_len as u64, total),
        );

        Ok(legacy_len as u64)
    }

    pub fn get_order_details(env: Env, order_id: u64) -> Result<Order, EscrowError> {
        read_order(&env, order_id)
    }

    pub fn get_dispute(env: Env, order_id: u64) -> Result<Dispute, EscrowError> {
        read_dispute(&env, order_id)
    }

    pub fn get_supported_tokens(env: Env) -> Vec<Address> {
        env.storage()
            .instance()
            .get(&DataKey::SupportedTokens)
            .unwrap_or_else(|| Vec::new(&env))
    }

    // ── Access Control Getters (Issue #275) ──────────────────────────────────

    pub fn get_admin(env: Env) -> Result<Address, EscrowError> {
        read_admin(&env)
    }

    pub fn get_fee_collector(env: Env) -> Result<Address, EscrowError> {
        env.storage()
            .instance()
            .get(&DataKey::FeeCollector)
            .ok_or(EscrowError::ContractNotInitialized)
    }

    pub fn get_order_count(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&DataKey::OrderCount)
            .unwrap_or(0)
    }
}

mod test;
