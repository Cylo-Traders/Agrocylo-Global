//! Issue #1640: balances whose `pool * contribution` product exceeds `i128`
//! must still quote, refund and pay out exactly.

extern crate std;

use soroban_sdk::{
    testutils::Address as _,
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, String, Vec,
};

use crate::{
    mul_div, DisputeResolution, EscrowError, ProductionEscrowContract,
    ProductionEscrowContractClient,
};

/// 10^36: multiplying by basis points alone already overflows `i128`.
const UNIT: i128 = 1_000_000_000_000_000_000_000_000_000_000_000_000;
const SHARE_A: i128 = 70 * UNIT;
const SHARE_B: i128 = 30 * UNIT;

struct Setup {
    env: Env,
    client: ProductionEscrowContractClient<'static>,
    token: Address,
    admin: Address,
    attester: Address,
    farmer: Address,
    a: Address,
    b: Address,
    buyer: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    let admin = Address::generate(&env);
    let attester = Address::generate(&env);
    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let client =
        ProductionEscrowContractClient::new(&env, &env.register(ProductionEscrowContract, ()));
    client.initialize(
        &admin,
        &Vec::from_array(&env, [token.clone()]),
        &Address::generate(&env),
        &300,
    );
    client.set_attester(&admin, &attester);
    Setup {
        client,
        token,
        admin,
        attester,
        farmer: Address::generate(&env),
        a: Address::generate(&env),
        b: Address::generate(&env),
        buyer: Address::generate(&env),
        env,
    }
}

impl Setup {
    fn funded_campaign(&self, contributions: &[(&Address, i128)]) -> u64 {
        let target = contributions.iter().map(|(_, amount)| amount).sum();
        let deadline = self.env.ledger().timestamp() + 1_000;
        let id = self
            .client
            .create_campaign(&self.farmer, &self.token, &target, &deadline);
        for (investor, amount) in contributions {
            StellarAssetClient::new(&self.env, &self.token).mint(investor, amount);
            self.client.invest(investor, &id, amount);
        }
        id
    }

    /// 100 raised, 70 released, one confirmed order of 40 (3% fee) => a pool
    /// of 30 + 38.8 = 68.8 units.
    fn harvested_campaign_with_revenue(&self) -> u64 {
        let id = self.funded_campaign(&[(&self.a, SHARE_A), (&self.b, SHARE_B)]);
        self.client.start_production(&self.farmer, &id);
        self.client.mark_harvest(
            &self.farmer,
            &self.attester,
            &id,
            &String::from_str(&self.env, "Maize"),
            &1,
            &String::from_str(&self.env, "kg"),
        );
        assert_eq!(self.balance(&self.farmer), 70 * UNIT);
        StellarAssetClient::new(&self.env, &self.token).mint(&self.buyer, &(40 * UNIT));
        let order = self.client.create_order(&self.buyer, &id, &(40 * UNIT));
        self.client.confirm_order(&self.buyer, &order);
        assert_eq!(self.balance(&self.client.address), 688 * (UNIT / 10));
        id
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }

    /// Asserts quote == refund == tokens received, and returns the amount.
    fn refund_matching_quote(&self, investor: &Address, id: u64) -> i128 {
        let quote = self.client.refundable_amount(investor, &id);
        let before = self.balance(investor);
        assert_eq!(self.client.refund(investor, &id), quote);
        assert_eq!(self.balance(investor) - before, quote);
        assert_eq!(self.client.refundable_amount(investor, &id), 0);
        quote
    }
}

#[test]
fn test_mul_div() {
    let env = Env::default();
    let max = i128::MAX;
    assert_eq!(mul_div(&env, 7, 3, 2), Ok(10));
    assert_eq!(mul_div(&env, max, max, max), Ok(max));
    assert_eq!(
        mul_div(&env, max, 9_999, 10_000),
        Ok(max - max / 10_000 - 1)
    );
    // Both sides of the switch to 256 bits, checked against a decomposition
    // that never overflows.
    for a in [max / 10_000, max / 10_000 + 1] {
        let expected = a / 7 * 10_000 + a % 7 * 10_000 / 7;
        assert_eq!(mul_div(&env, a, 10_000, 7).ok(), Some(expected));
    }
    // Quotient itself does not fit, or is undefined.
    assert_eq!(mul_div(&env, max, 2, 1), Err(EscrowError::InvalidAmount));
    assert_eq!(mul_div(&env, 1, 1, 0), Err(EscrowError::InvalidAmount));
    assert_eq!(mul_div(&env, max, 2, 0), Err(EscrowError::InvalidAmount));
}

#[test]
fn test_large_refund_matches_quote_after_start_tranche_and_partial_refund() {
    let s = setup();
    let id = s.funded_campaign(&[(&s.a, SHARE_A), (&s.b, SHARE_B)]);
    s.client.start_production(&s.farmer, &id);
    s.client.mark_campaign_failed(&s.admin, &id);

    // B's quote must not move when A is refunded first.
    let quote_b = s.client.refundable_amount(&s.b, &id);
    assert_eq!(s.refund_matching_quote(&s.a, id), 49 * UNIT);
    assert_eq!(s.client.refundable_amount(&s.b, &id), quote_b);
    assert_eq!(s.refund_matching_quote(&s.b, id), 21 * UNIT);
    assert_eq!(s.balance(&s.client.address), 0);
}

#[test]
fn test_large_refund_matches_quote_after_all_tranches_and_revenue() {
    let s = setup();
    let id = s.harvested_campaign_with_revenue();
    s.client.mark_campaign_failed(&s.admin, &id);

    assert_eq!(s.refund_matching_quote(&s.a, id), 4_816 * (UNIT / 100));
    // The batch path must agree with the quote as well.
    let quote_b = s.client.refundable_amount(&s.b, &id);
    assert_eq!(quote_b, 2_064 * (UNIT / 100));
    assert_eq!(
        s.client
            .batch_refund_investors(&id, &Vec::from_array(&s.env, [s.a.clone(), s.b.clone()])),
        (1, quote_b)
    );
    assert_eq!(s.balance(&s.client.address), 0);
}

#[test]
fn test_large_settled_campaign_pays_returns() {
    let s = setup();
    let id = s.harvested_campaign_with_revenue();
    s.client.settle(&s.farmer, &id);
    assert_eq!(s.client.claim_returns(&s.a, &id), 4_816 * (UNIT / 100));
    assert_eq!(s.client.claim_returns(&s.b, &id), 2_064 * (UNIT / 100));
}

#[test]
fn test_large_partial_dispute_resolution() {
    let s = setup();
    let id = s.funded_campaign(&[(&s.a, SHARE_A), (&s.b, SHARE_B)]);
    s.client.start_production(&s.farmer, &id);
    s.client.open_dispute(&s.a, &id);
    s.client
        .resolve_dispute(&s.admin, &id, &DisputeResolution::Partial(5_000));
    // Farmer: 30 tranche + half of the remaining 70. Investors split 35.
    assert_eq!(s.balance(&s.farmer), 65 * UNIT);
    assert_eq!(s.client.claim_returns(&s.a, &id), 245 * (UNIT / 10));
    assert_eq!(s.client.claim_returns(&s.b, &id), 105 * (UNIT / 10));
}

#[test]
fn test_max_i128_campaign_refund_matches_quote() {
    let s = setup();
    let id = s.funded_campaign(&[(&s.a, i128::MAX - 1), (&s.b, 1)]);
    s.client.start_production(&s.farmer, &id);
    s.client.mark_campaign_failed(&s.admin, &id);

    let pool = s.balance(&s.client.address);
    let refunded = s.refund_matching_quote(&s.a, id);
    // Only B's sub-unit share is rounded away.
    assert_eq!(refunded, pool - 1);
    assert_eq!(s.client.refundable_amount(&s.b, &id), 0);
}
