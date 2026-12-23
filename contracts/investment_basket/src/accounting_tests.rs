//! Basket accounting at the edges: amounts whose intermediate products exceed
//! `i128` (Issue #1638) and escrows whose reported payout does not match the
//! tokens actually moved (Issue #1639).

extern crate std;

use production_escrow_v2::{ProductionEscrowContract, ProductionEscrowContractClient};
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    vec, Address, Env, IntoVal, Val,
};

use crate::{mul_div, BasketError, InvestmentBasketContract, InvestmentBasketContractClient};

const DAY: u64 = 24 * 60 * 60;

fn deploy_token(env: &Env) -> Address {
    env.register_stellar_asset_contract_v2(Address::generate(env))
        .address()
}

fn deploy_basket(
    env: &Env,
    escrow: &Address,
) -> (InvestmentBasketContractClient<'static>, Address) {
    let admin = Address::generate(env);
    let basket =
        InvestmentBasketContractClient::new(env, &env.register(InvestmentBasketContract, ()));
    basket.initialize(&admin, escrow);
    (basket, admin)
}

// ---------------------------------------------------------------------------
// Issue #1638: overflow boundaries
// ---------------------------------------------------------------------------

/// Largest deposit the old `total_deposit * 10_000 bps` math could handle.
const OLD_FUNDING_MAX: i128 = i128::MAX / 10_000;
/// Largest `x` for which the old claim math's `x * x` fit in `i128`.
const OLD_CLAIM_MAX: i128 = 13_043_817_825_332_782_212;

/// Two depositors go through deposit -> fund -> campaigns fail -> claim, and
/// must get everything back.
fn run_lifecycle(first: i128, second: i128) {
    let total = first + second;
    let env = Env::default();
    env.mock_all_auths();
    let token = deploy_token(&env);
    let escrow =
        ProductionEscrowContractClient::new(&env, &env.register(ProductionEscrowContract, ()));
    escrow.initialize(
        &Address::generate(&env),
        &vec![&env, token.clone()],
        &Address::generate(&env),
        &300,
    );
    let (basket, admin) = deploy_basket(&env, &escrow.address);

    let deadline = env.ledger().timestamp() + DAY;
    let farmer = Address::generate(&env);
    // Targets sit above each share so the campaigns miss them and fail.
    let c1 = escrow.create_campaign(&farmer, &token, &i128::MAX, &deadline);
    let c2 = escrow.create_campaign(&farmer, &token, &i128::MAX, &deadline);
    let id = basket.create_basket(
        &admin,
        &token,
        &vec![&env, (c1, 6_000u32), (c2, 4_000u32)],
        &0,
        &0,
    );

    let depositors = [
        (Address::generate(&env), first),
        (Address::generate(&env), second),
    ];
    for (who, amount) in &depositors {
        StellarAssetClient::new(&env, &token).mint(who, amount);
        basket.deposit(who, &id, amount);
    }
    basket.fund_basket(&admin, &id);

    // floor(total * 6000 / 10000), decomposed so it cannot overflow.
    let expected = total / 10_000 * 6_000 + total % 10_000 * 6_000 / 10_000;
    let funded = basket.get_basket(&id);
    assert_eq!(funded.total_invested, total);
    assert_eq!(funded.total_skipped, 0);
    assert_eq!(
        funded.constituents.get(0).unwrap().invested_amount,
        expected
    );
    assert_eq!(
        funded.constituents.get(1).unwrap().invested_amount,
        total - expected
    );

    env.ledger().with_mut(|l| l.timestamp = deadline + 1);
    escrow.finalize_failed(&c1);
    escrow.finalize_failed(&c2);
    for (who, amount) in &depositors {
        assert_eq!(basket.claim_basket_returns(who, &id), *amount);
        assert_eq!(TokenClient::new(&env, &token).balance(who), *amount);
    }
    assert_eq!(TokenClient::new(&env, &token).balance(&basket.address), 0);
}

#[test]
fn test_lifecycle_at_and_above_old_claim_limit() {
    assert!(OLD_CLAIM_MAX.checked_mul(OLD_CLAIM_MAX).is_some());
    assert!((OLD_CLAIM_MAX + 1).checked_mul(OLD_CLAIM_MAX + 1).is_none());
    run_lifecycle(OLD_CLAIM_MAX - 1, 1);
    run_lifecycle(OLD_CLAIM_MAX, 1);
}

#[test]
fn test_lifecycle_at_and_above_old_funding_limit() {
    run_lifecycle(OLD_FUNDING_MAX - 7, 7);
    run_lifecycle(OLD_FUNDING_MAX, 1);
}

#[test]
fn test_lifecycle_at_i128_max() {
    // The most a single token balance can hold, so the real upper bound.
    run_lifecycle(i128::MAX / 3, i128::MAX - i128::MAX / 3);
}

#[test]
fn test_mul_div_edges() {
    let env = Env::default();
    assert_eq!(
        mul_div(&env, i128::MAX, i128::MAX, i128::MAX),
        Some(i128::MAX)
    );
    assert_eq!(mul_div(&env, 7, 3, 2), Some(10));
    assert_eq!(mul_div(&env, i128::MAX, 2, 1), None);
    assert_eq!(mul_div(&env, 1, 1, 0), None);
    assert_eq!(mul_div(&env, i128::MAX, 2, 0), None);
}

// ---------------------------------------------------------------------------
// Issue #1639: escrow report vs. tokens actually received
// ---------------------------------------------------------------------------

#[contracttype]
#[derive(Clone, Copy)]
pub enum Behaviour {
    /// Pays out but reports 0.
    PayReportZero,
    /// Pays out but returns something that is not an amount.
    PayReportVoid,
    /// Reports an amount but pays nothing.
    ReportOnly,
    /// Takes tokens from the basket instead of paying it.
    Drain,
}

#[contracttype]
enum MockKey {
    Token,
    Behaviour,
}

#[contract]
struct MockEscrow;

#[contractimpl]
impl MockEscrow {
    pub fn setup(env: Env, token: Address, behaviour: Behaviour) {
        env.storage().instance().set(&MockKey::Token, &token);
        env.storage()
            .instance()
            .set(&MockKey::Behaviour, &behaviour);
    }

    pub fn invest(env: Env, investor: Address, _campaign_id: u64, amount: i128) {
        Self::token(&env).transfer(&investor, &env.current_contract_address(), &amount);
    }

    pub fn claim_returns(env: Env, investor: Address, _campaign_id: u64) -> Val {
        let this = env.current_contract_address();
        let token = Self::token(&env);
        let held = token.balance(&this);
        match env.storage().instance().get(&MockKey::Behaviour).unwrap() {
            Behaviour::PayReportZero => {
                token.transfer(&this, &investor, &held);
                0i128.into_val(&env)
            }
            Behaviour::PayReportVoid => {
                token.transfer(&this, &investor, &held);
                ().into_val(&env)
            }
            Behaviour::ReportOnly => held.into_val(&env),
            Behaviour::Drain => {
                token.transfer(&investor, &this, &1);
                held.into_val(&env)
            }
        }
    }

    fn token(env: &Env) -> TokenClient<'_> {
        TokenClient::new(env, &env.storage().instance().get(&MockKey::Token).unwrap())
    }
}

struct MockSetup {
    env: Env,
    basket: InvestmentBasketContractClient<'static>,
    escrow: MockEscrowClient<'static>,
    token: Address,
    admin: Address,
}

fn setup_mock(behaviour: Behaviour) -> MockSetup {
    let env = Env::default();
    // Lets `Drain` move basket funds without the basket's consent, standing in
    // for a token that permits it (e.g. clawback).
    env.mock_all_auths_allowing_non_root_auth();
    let token = deploy_token(&env);
    let escrow = MockEscrowClient::new(&env, &env.register(MockEscrow, ()));
    escrow.setup(&token, &behaviour);
    let (basket, admin) = deploy_basket(&env, &escrow.address);
    MockSetup {
        env,
        basket,
        escrow,
        token,
        admin,
    }
}

impl MockSetup {
    fn open_basket(&self) -> u64 {
        self.basket.create_basket(
            &self.admin,
            &self.token,
            &vec![&self.env, (1u64, 10_000u32)],
            &0,
            &0,
        )
    }

    fn deposit(&self, basket_id: u64, amount: i128) -> Address {
        let who = Address::generate(&self.env);
        StellarAssetClient::new(&self.env, &self.token).mint(&who, &amount);
        self.basket.deposit(&who, &basket_id, &amount);
        who
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }
}

fn assert_unreported_payout_is_distributed(behaviour: Behaviour) {
    let s = setup_mock(behaviour);
    let id = s.open_basket();
    let a = s.deposit(id, 600);
    let b = s.deposit(id, 400);
    s.basket.fund_basket(&s.admin, &id);

    assert_eq!(s.basket.claim_basket_returns(&a, &id), 600);
    let basket = s.basket.get_basket(&id);
    assert_eq!(basket.total_collected, 1_000);
    let constituent = basket.constituents.get(0).unwrap();
    assert!(constituent.swept);
    assert_eq!(constituent.collected_amount, 1_000);

    // Swept once, credited once: B gets the rest and nothing is stranded.
    assert_eq!(s.basket.claim_basket_returns(&b, &id), 400);
    assert_eq!(s.balance(&s.basket.address), 0);
}

#[test]
fn test_tokens_are_distributed_when_escrow_reports_zero() {
    assert_unreported_payout_is_distributed(Behaviour::PayReportZero);
}

#[test]
fn test_tokens_are_distributed_when_escrow_returns_no_amount() {
    assert_unreported_payout_is_distributed(Behaviour::PayReportVoid);
}

#[test]
fn test_reported_amount_without_tokens_is_not_credited() {
    let s = setup_mock(Behaviour::ReportOnly);
    let id = s.open_basket();
    let who = s.deposit(id, 1_000);
    s.basket.fund_basket(&s.admin, &id);

    assert_eq!(
        s.basket.try_claim_basket_returns(&who, &id),
        Err(Ok(BasketError::NothingToClaim))
    );
    // Still unswept, so it pays out once the escrow really transfers.
    s.escrow.setup(&s.token, &Behaviour::PayReportZero);
    assert_eq!(s.basket.claim_basket_returns(&who, &id), 1_000);
}

#[test]
fn test_claim_that_drains_basket_is_rolled_back() {
    let s = setup_mock(Behaviour::Drain);
    let id = s.open_basket();
    let who = s.deposit(id, 1_000);
    s.basket.fund_basket(&s.admin, &id);
    // Funds of an unrelated, still-open basket held by the same contract.
    let other = s.open_basket();
    s.deposit(other, 500);

    assert_eq!(
        s.basket.try_claim_basket_returns(&who, &id),
        Err(Ok(BasketError::InvalidBalanceChange))
    );
    assert_eq!(s.balance(&s.basket.address), 500);
    assert_eq!(s.balance(&s.escrow.address), 1_000);
    assert!(!s.basket.get_basket(&id).constituents.get(0).unwrap().swept);
}
