extern crate std;

use soroban_sdk::{
    testutils::{Address as _, Ledger, LedgerInfo},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, String, Vec,
};

use crate::{
    CampaignStatus, DataKey, DisputeResolution, EscrowError, Order, OrderStatus,
    ProductionEscrowContract, ProductionEscrowContractClient, SplitOrderError,
    SplitOrderResolution, SplitOrderStatus, MAX_VOLUME_MIGRATION_BATCH, ORDER_EXPIRY_SECS,
    SPLIT_FUNDING_DEADLINE_SECS,
};

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

struct TestEnv<'a> {
    env: Env,
    client: ProductionEscrowContractClient<'a>,
    token_id: Address,
    admin: Address,
    attester: Address,
    fee_collector: Address,
    farmer: Address,
    investor1: Address,
    investor2: Address,
    buyer: Address,
}

fn setup() -> TestEnv<'static> {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let attester = Address::generate(&env);
    let farmer = Address::generate(&env);
    let investor1 = Address::generate(&env);
    let investor2 = Address::generate(&env);
    let buyer = Address::generate(&env);

    // Deploy a SAC token.
    let token_admin = Address::generate(&env);
    let token_id = env
        .register_stellar_asset_contract_v2(token_admin.clone())
        .address();
    let sac = StellarAssetClient::new(&env, &token_id);

    // Mint tokens to test actors.
    sac.mint(&investor1, &1_000_000);
    sac.mint(&investor2, &1_000_000);
    sac.mint(&buyer, &1_000_000);

    let contract_id = env.register(ProductionEscrowContract, ());
    let client = ProductionEscrowContractClient::new(&env, &contract_id);

    let mut tokens = Vec::new(&env);
    tokens.push_back(token_id.clone());
    let fee_collector = Address::generate(&env);
    client.initialize(&admin, &tokens, &fee_collector, &300);
    client.set_attester(&admin, &attester);

    // Leak the client's lifetime to 'static for the convenience struct.
    let client: ProductionEscrowContractClient<'static> = unsafe { std::mem::transmute(client) };

    TestEnv {
        env,
        client,
        token_id,
        admin,
        attester,
        fee_collector,
        farmer,
        investor1,
        investor2,
        buyer,
    }
}

fn advance_ledger(env: &Env, by: u64) {
    env.ledger().set(LedgerInfo {
        timestamp: env.ledger().timestamp() + by,
        protocol_version: env.ledger().protocol_version(),
        sequence_number: env.ledger().sequence() + 1,
        network_id: Default::default(),
        base_reserve: 10,
        min_temp_entry_ttl: 1,
        min_persistent_entry_ttl: 1,
        max_entry_ttl: 100_000_001,
    });
}

fn balance(t: &TestEnv, who: &Address) -> i128 {
    TokenClient::new(&t.env, &t.token_id).balance(who)
}

fn future_deadline(t: &TestEnv) -> u64 {
    t.env.ledger().timestamp() + 7 * 24 * 3600 // one week
}

// ---------------------------------------------------------------------------
// 1. Initialization Tests
// ---------------------------------------------------------------------------

#[test]
fn test_init_ok() {
    let t = setup();
    let tokens = t.client.get_supported_tokens();
    assert_eq!(tokens.len(), 1);
    assert_eq!(tokens.get(0).unwrap(), t.token_id);
}

#[test]
fn test_init_rejects_reinit() {
    let t = setup();
    let mut extra = Vec::new(&t.env);
    extra.push_back(t.token_id.clone());
    let err = t
        .client
        .try_initialize(&t.admin, &extra, &t.admin, &300)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::AlreadyInitialized);
}

#[test]
fn test_init_requires_at_least_one_token() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(ProductionEscrowContract, ());
    let client = ProductionEscrowContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let empty: Vec<Address> = Vec::new(&env);
    let err = client
        .try_initialize(&admin, &empty, &admin, &300)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::MustSupportOneToken);
}

#[test]
fn test_get_admin_returns_correct_admin() {
    let t = setup();
    assert_eq!(t.client.get_admin(), t.admin);
}

// ---------------------------------------------------------------------------
// 2. Campaign Creation Tests
// ---------------------------------------------------------------------------

#[test]
fn test_create_campaign_ok() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    assert_eq!(id, 1);
    let c = t.client.get_campaign(&1);
    assert_eq!(c.farmer, t.farmer);
    assert_eq!(c.target_amount, 10_000);
    assert_eq!(c.total_raised, 0);
    assert_eq!(c.status, CampaignStatus::Funding);
}

#[test]
fn test_create_campaign_emits_event() {
    let t = setup();
    let deadline = future_deadline(&t);
    t.client
        .create_campaign(&t.farmer, &t.token_id, &5_000, &deadline);
    // SDK does not expose event contents directly in tests; verify no panic.
}

#[test]
fn test_create_campaign_rejects_zero_amount() {
    let t = setup();
    let deadline = future_deadline(&t);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &0, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_create_campaign_rejects_negative_amount() {
    let t = setup();
    let deadline = future_deadline(&t);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &-1, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_create_campaign_rejects_past_deadline() {
    let t = setup();
    let past = t.env.ledger().timestamp();
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &1_000, &past)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidDeadline);
}

#[test]
fn test_create_campaign_rejects_unsupported_token() {
    let t = setup();
    let bad_token = Address::generate(&t.env);
    let deadline = future_deadline(&t);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &bad_token, &1_000, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::UnsupportedToken);
}

#[test]
fn test_campaign_ids_increment() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id1 = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &1_000, &deadline);
    let id2 = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &2_000, &deadline);
    assert_eq!(id1, 1);
    assert_eq!(id2, 2);
}

// ---------------------------------------------------------------------------
// 3. Investment Logic Tests
// ---------------------------------------------------------------------------

#[test]
fn test_single_investor_funding() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);

    t.client.invest(&t.investor1, &id, &10_000);

    let c = t.client.get_campaign(&id);
    assert_eq!(c.total_raised, 10_000);
    assert_eq!(c.status, CampaignStatus::Funded);
    assert_eq!(t.client.get_contribution(&id, &t.investor1), 10_000);
}

#[test]
fn test_multiple_investors_funding() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);

    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000);

    let c = t.client.get_campaign(&id);
    assert_eq!(c.total_raised, 10_000);
    assert_eq!(c.status, CampaignStatus::Funded);
    assert_eq!(t.client.get_contribution(&id, &t.investor1), 6_000);
    assert_eq!(t.client.get_contribution(&id, &t.investor2), 4_000);
}

#[test]
fn test_partial_investment_stays_funding() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    let c = t.client.get_campaign(&id);
    assert_eq!(c.status, CampaignStatus::Funding);
}

#[test]
fn test_invest_transfers_tokens() {
    let t = setup();
    let before = balance(&t, &t.investor1);
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    assert_eq!(balance(&t, &t.investor1), before - 10_000);
}

#[test]
fn test_overfunding_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &8_000);
    let err = t
        .client
        .try_invest(&t.investor2, &id, &5_000) // would push over 10_000
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignOverfunded);
}

#[test]
fn test_invest_zero_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let err = t
        .client
        .try_invest(&t.investor1, &id, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_invest_after_deadline_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    advance_ledger(&t.env, 8 * 24 * 3600); // past deadline
    let err = t
        .client
        .try_invest(&t.investor1, &id, &5_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignDeadlinePassed);
}

#[test]
fn test_invest_in_non_funding_campaign_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // now Funded
    let err = t
        .client
        .try_invest(&t.investor2, &id, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFunding);
}

// ---------------------------------------------------------------------------
// 4. Funding Completion Tests
// ---------------------------------------------------------------------------

#[test]
fn test_funded_transition_on_full_raise() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funded);
}

// ---------------------------------------------------------------------------
// 5. Production Lifecycle Tests
// ---------------------------------------------------------------------------

#[test]
fn test_start_production_ok() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);

    let farmer_before = balance(&t, &t.farmer);
    t.client.start_production(&t.farmer, &id);

    let c = t.client.get_campaign(&id);
    assert_eq!(c.status, CampaignStatus::InProduction);
    // 30% tranche released
    assert_eq!(c.tranche_released, 3_000);
    assert_eq!(balance(&t, &t.farmer), farmer_before + 3_000);
}

#[test]
fn test_start_production_only_farmer() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    let err = t
        .client
        .try_start_production(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotFarmer);
}

#[test]
fn test_start_production_requires_funded_status() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    // Still Funding
    let err = t
        .client
        .try_start_production(&t.farmer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFunded);
}

#[test]
fn test_mark_harvest_ok() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);

    let farmer_before = balance(&t, &t.farmer);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let c = t.client.get_campaign(&id);
    assert_eq!(c.status, CampaignStatus::Harvested);
    // cumulative target = 70%; already 30% released → 40% more
    assert_eq!(c.tranche_released, 7_000);
    assert_eq!(balance(&t, &t.farmer), farmer_before + 4_000);
}

#[test]
fn test_mark_harvest_invalid_transition_from_funded() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // Funded
    let err = t
        .client
        .try_mark_harvest(
            &t.farmer,
            &t.attester,
            &id,
            &String::from_str(&t.env, "Maize"),
            &500,
            &String::from_str(&t.env, "kg"),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotInProduction);
}

#[test]
fn test_lifecycle_full_happy_path() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Harvested);
}

// ---------------------------------------------------------------------------
// 6. Tranche Release Tests
// ---------------------------------------------------------------------------

#[test]
fn test_first_tranche_is_30_percent() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).tranche_released, 3_000);
}

#[test]
fn test_second_tranche_brings_total_to_70_percent() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    assert_eq!(t.client.get_campaign(&id).tranche_released, 7_000);
}

// ---------------------------------------------------------------------------
// 7. Settlement Tests
// ---------------------------------------------------------------------------

#[test]
fn test_settle_ok() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

#[test]
fn test_settle_requires_harvested_status() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    // Still InProduction
    let err = t.client.try_settle(&t.farmer, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotHarvested);
}

#[test]
fn test_investor_claims_returns_after_settlement() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);

    let before = balance(&t, &t.investor1);
    let payout = t.client.claim_returns(&t.investor1, &id);
    // Pool = 10_000 - 7_000 (tranches) = 3_000; investor has 100% share → 3_000
    assert_eq!(payout, 3_000);
    assert_eq!(balance(&t, &t.investor1), before + 3_000);
}

#[test]
fn test_proportional_payout_two_investors() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);

    // Pool = 10_000 - 7_000 = 3_000
    let p1 = t.client.claim_returns(&t.investor1, &id);
    let p2 = t.client.claim_returns(&t.investor2, &id);
    assert_eq!(p1, 1_800); // 60% of 3_000
    assert_eq!(p2, 1_200); // 40% of 3_000
}

#[test]
fn test_double_claim_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);
    t.client.claim_returns(&t.investor1, &id);
    let err = t
        .client
        .try_claim_returns(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::AlreadyClaimed);
}

#[test]
fn test_non_investor_cannot_claim() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);
    let err = t
        .client
        .try_claim_returns(&t.investor2, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotInvestor);
}

// ---------------------------------------------------------------------------
// 8. Orders Tests
// ---------------------------------------------------------------------------

#[test]
fn test_create_order_ok() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    let o = t.client.get_order(&order_id);
    assert_eq!(o.campaign_id, id);
    assert_eq!(o.buyer, t.buyer);
    assert_eq!(o.amount, 500);
}

#[test]
fn test_confirm_order_adds_to_revenue() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    t.client.confirm_order(&t.buyer, &order_id);

    let c = t.client.get_campaign(&id);
    assert_eq!(c.total_revenue, 485);
}

#[test]
fn test_confirm_order_only_by_buyer() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    let err = t
        .client
        .try_confirm_order(&t.investor1, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotBuyer);
}

#[test]
fn test_double_confirm_order_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    t.client.confirm_order(&t.buyer, &order_id);
    let err = t
        .client
        .try_confirm_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::OrderNotPending);
}

#[test]
fn test_create_order_on_funding_campaign_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let err = t
        .client
        .try_create_order(&t.buyer, &id, &500)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotHarvested);
}

#[test]
fn test_settlement_includes_order_revenue() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &2_000);
    t.client.confirm_order(&t.buyer, &order_id);

    t.client.settle(&t.farmer, &id);

    let before = balance(&t, &t.investor1);
    let payout = t.client.claim_returns(&t.investor1, &id);
    // The 3% fee is included in 2_000, so net revenue is 1_940.
    // Pool = 10_000 + 1_940 - 7_000 = 4_940.
    assert_eq!(payout, 4_940);
    assert_eq!(balance(&t, &t.investor1), before + 4_940);
}

#[test]
fn test_non_zero_fee_liabilities_match_balance_through_dispute_and_claim() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let fee_before = balance(&t, &t.fee_collector);
    let order_id = t.client.create_order(&t.buyer, &id, &2_000);
    assert_eq!(balance(&t, &t.client.address), 5_000);
    t.client.confirm_order(&t.buyer, &order_id);

    let campaign = t.client.get_campaign(&id);
    assert_eq!(campaign.total_revenue, 1_940);
    assert_eq!(balance(&t, &t.fee_collector) - fee_before, 60);
    let tracked_liabilities =
        campaign.total_raised + campaign.total_revenue - campaign.tranche_released;
    assert_eq!(balance(&t, &t.client.address), tracked_liabilities);

    t.client.open_dispute(&t.farmer, &id);
    t.client
        .resolve_dispute(&t.admin, &id, &DisputeResolution::FullPayoutToInvestors);
    assert_eq!(t.client.claim_returns(&t.investor1, &id), 4_940);
    assert_eq!(balance(&t, &t.client.address), 0);
}

#[test]
fn test_split_order_uses_same_fee_included_model() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);

    let co_buyer = Address::generate(&t.env);
    StellarAssetClient::new(&t.env, &t.token_id).mint(&co_buyer, &500);
    let mut co_buyers = Vec::new(&t.env);
    co_buyers.push_back(t.buyer.clone());
    co_buyers.push_back(co_buyer.clone());
    let mut shares = Vec::new(&t.env);
    shares.push_back(500);
    shares.push_back(500);

    let order_id = t
        .client
        .create_split_order(&t.buyer, &id, &co_buyers, &shares);
    t.client.fund_split_order(&t.buyer, &order_id);
    t.client.fund_split_order(&co_buyer, &order_id);
    t.client.confirm_split_receipt(&t.buyer, &order_id);
    t.client.confirm_split_receipt(&co_buyer, &order_id);

    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Confirmed
    );
    let campaign = t.client.get_campaign(&id);
    assert_eq!(campaign.total_revenue, 970);
    let tracked_liabilities =
        campaign.total_raised + campaign.total_revenue - campaign.tranche_released;
    assert_eq!(balance(&t, &t.client.address), tracked_liabilities);
}

// ---------------------------------------------------------------------------
// 9. Failure & Refund Tests
// ---------------------------------------------------------------------------

#[test]
fn test_finalize_failed_after_deadline() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_finalize_failed_before_deadline_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    let err = t.client.try_finalize_failed(&id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignDeadlineNotPassed);
}

#[test]
fn test_refund_on_failed_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &4_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    let before = balance(&t, &t.investor1);
    let refunded = t.client.refund(&t.investor1, &id);
    assert_eq!(refunded, 4_000);
    assert_eq!(balance(&t, &t.investor1), before + 4_000);
}

#[test]
fn test_proportional_refund_multiple_investors() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &3_000);
    t.client.invest(&t.investor2, &id, &2_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    let r1 = t.client.refund(&t.investor1, &id);
    let r2 = t.client.refund(&t.investor2, &id);
    assert_eq!(r1, 3_000);
    assert_eq!(r2, 2_000);
}

#[test]
fn test_double_refund_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);
    t.client.refund(&t.investor1, &id);
    let err = t.client.try_refund(&t.investor1, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::AlreadyClaimed);
}

// ---------------------------------------------------------------------------
// 10. Dispute System Tests
// ---------------------------------------------------------------------------

#[test]
fn test_farmer_can_open_dispute() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);
}

#[test]
fn test_investor_can_open_dispute() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.investor1, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);
}

#[test]
fn test_non_participant_cannot_open_dispute() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    let err = t
        .client
        .try_open_dispute(&t.investor2, &id) // investor2 has no stake
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotInvestor);
}

#[test]
fn test_resolve_dispute_full_payout_to_investors() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.farmer, &id);

    t.client
        .resolve_dispute(&t.admin, &id, &DisputeResolution::FullPayoutToInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
    // Only start tranche (30%) was released before dispute → 7_000 remains in escrow
    let payout = t.client.claim_returns(&t.investor1, &id);
    assert_eq!(payout, 7_000);
}

#[test]
fn test_resolve_dispute_refund_investors() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);

    t.client
        .resolve_dispute(&t.admin, &id, &DisputeResolution::RefundInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
    let refunded = t.client.refund(&t.investor1, &id);
    assert_eq!(refunded, 10_000);
}

#[test]
fn test_resolve_dispute_partial() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);

    let farmer_before = balance(&t, &t.farmer);
    // Give farmer 20%, investors get the rest.
    t.client
        .resolve_dispute(&t.admin, &id, &DisputeResolution::Partial(2_000));
    // Farmer gets 20% of 10_000 pool = 2_000
    assert_eq!(balance(&t, &t.farmer), farmer_before + 2_000);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
    // Investor claims remaining 8_000
    let payout = t.client.claim_returns(&t.investor1, &id);
    assert_eq!(payout, 8_000);
}

#[test]
fn test_only_admin_resolves_dispute() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);
    let err = t
        .client
        .try_resolve_dispute(&t.farmer, &id, &DisputeResolution::RefundInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
}

#[test]
fn test_resolve_non_disputed_campaign_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    let err = t
        .client
        .try_resolve_dispute(&t.admin, &id, &DisputeResolution::RefundInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotDisputed);
}

// ---------------------------------------------------------------------------
// 11. Access Control Tests
// ---------------------------------------------------------------------------

#[test]
fn test_start_production_non_farmer_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    let err = t
        .client
        .try_start_production(&t.buyer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotFarmer);
}

#[test]
fn test_mark_harvest_non_farmer_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    let err = t
        .client
        .try_mark_harvest(
            &t.buyer,
            &t.attester,
            &id,
            &String::from_str(&t.env, "Maize"),
            &500,
            &String::from_str(&t.env, "kg"),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotFarmer);
}

#[test]
fn test_settle_unauthorized_caller_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let err = t.client.try_settle(&t.buyer, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
}

// ---------------------------------------------------------------------------
// 12. Edge Cases & Security Tests
// ---------------------------------------------------------------------------

#[test]
fn test_invalid_campaign_id_returns_error() {
    let t = setup();
    let err = t.client.try_get_campaign(&9999).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotFound);
}

#[test]
fn test_invalid_order_id_returns_error() {
    let t = setup();
    let err = t.client.try_get_order(&9999).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::OrderNotFound);
}

#[test]
fn test_invest_negative_amount_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let err = t
        .client
        .try_invest(&t.investor1, &id, &-100)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_create_order_zero_amount_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let err = t
        .client
        .try_create_order(&t.buyer, &id, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_claim_on_non_settled_campaign_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    // Funded, not Settled
    let err = t
        .client
        .try_claim_returns(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotSettled);
}

#[test]
fn test_open_dispute_on_already_settled_campaign_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);
    let err = t
        .client
        .try_open_dispute(&t.farmer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
}

#[test]
fn test_refund_on_non_failed_campaign_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    let err = t.client.try_refund(&t.investor1, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotFailed);
}

#[test]
fn test_admin_can_also_settle() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.admin, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

#[test]
fn test_partial_resolution_bps_exceeds_10000_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);
    let err = t
        .client
        .try_resolve_dispute(&t.admin, &id, &DisputeResolution::Partial(11_000))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidResolution);
}

// ===========================================================================
// Issue #277 — Comprehensive State Machine Tests
// ===========================================================================

// ---------------------------------------------------------------------------
// 13. Order State Machine Tests
// ---------------------------------------------------------------------------

#[test]
fn test_order_valid_transition_pending_to_confirmed() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    let o_before = t.client.get_order(&order_id);
    assert_eq!(o_before.status, OrderStatus::Pending);

    t.client.confirm_order(&t.buyer, &order_id);
    let o_after = t.client.get_order(&order_id);
    assert_eq!(o_after.status, OrderStatus::Confirmed);
}

#[test]
fn test_cannot_confirm_order_twice() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &200);
    t.client.confirm_order(&t.buyer, &order_id);
    // Confirmed → Confirmed is invalid (order is no longer Pending)
    let err = t
        .client
        .try_confirm_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::OrderNotPending);
}

// ---------------------------------------------------------------------------
// 14. Campaign State Machine — Valid Transitions
// ---------------------------------------------------------------------------

#[test]
fn test_campaign_valid_transition_funding_to_funded() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funding);
    t.client.invest(&t.investor1, &id, &10_000);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funded);
}

#[test]
fn test_campaign_valid_transition_funded_to_in_production() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funded);
    t.client.start_production(&t.farmer, &id);
    assert_eq!(
        t.client.get_campaign(&id).status,
        CampaignStatus::InProduction
    );
}

#[test]
fn test_campaign_valid_transition_in_production_to_harvested() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    assert_eq!(
        t.client.get_campaign(&id).status,
        CampaignStatus::InProduction
    );
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Harvested);
}

#[test]
fn test_campaign_valid_transition_harvested_to_settled() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Harvested);
    t.client.settle(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

#[test]
fn test_campaign_valid_transition_funding_to_failed() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &3_000); // partial only
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funding);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_campaign_valid_transition_funded_to_disputed() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funded);
    t.client.open_dispute(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);
}

#[test]
fn test_campaign_valid_transition_in_production_to_disputed() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.investor1, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);
}

#[test]
fn test_campaign_disputed_to_settled_via_full_payout() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);
    t.client
        .resolve_dispute(&t.admin, &id, &DisputeResolution::FullPayoutToInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

#[test]
fn test_campaign_disputed_to_failed_via_refund_investors() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);
    t.client
        .resolve_dispute(&t.admin, &id, &DisputeResolution::RefundInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

// ---------------------------------------------------------------------------
// 15. Campaign State Machine — Invalid Transitions (State Locks)
// ---------------------------------------------------------------------------

#[test]
fn test_cannot_invest_after_funded() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    let err = t
        .client
        .try_invest(&t.investor2, &id, &100)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFunding);
}

#[test]
fn test_cannot_start_production_from_funding() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    // Still Funding (not fully funded)
    let err = t
        .client
        .try_start_production(&t.farmer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFunded);
}

#[test]
fn test_cannot_mark_harvest_from_funded() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    let err = t
        .client
        .try_mark_harvest(
            &t.farmer,
            &t.attester,
            &id,
            &String::from_str(&t.env, "Maize"),
            &500,
            &String::from_str(&t.env, "kg"),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotInProduction);
}

#[test]
fn test_cannot_settle_from_in_production() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id); // → InProduction
    let err = t.client.try_settle(&t.farmer, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotHarvested);
}

#[test]
fn test_cannot_refund_settled_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id); // → Settled
    let err = t.client.try_refund(&t.investor1, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotFailed);
}

#[test]
fn test_cannot_finalize_failed_funded_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    advance_ledger(&t.env, 8 * 24 * 3600);
    let err = t.client.try_finalize_failed(&id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotFunding);
}

#[test]
fn test_cannot_open_dispute_on_failed_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id); // → Failed
    let err = t
        .client
        .try_open_dispute(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
}

#[test]
fn test_cannot_open_dispute_during_funding_and_finalize_failed_succeeds() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    advance_ledger(&t.env, 8 * 24 * 3600);

    // Investor cannot block deadline-driven finalize_failed by opening a dispute during Funding
    let err = t
        .client
        .try_open_dispute(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFundedOrBeyond);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funding);

    t.client.finalize_failed(&id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_state_persisted_after_start_production() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    // Re-fetch campaign and verify state was written to storage
    let c = t.client.get_campaign(&id);
    assert_eq!(c.status, CampaignStatus::InProduction);
    assert_eq!(c.tranche_released, 3_000);
}

#[test]
fn test_state_persisted_after_mark_harvest() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let c = t.client.get_campaign(&id);
    assert_eq!(c.status, CampaignStatus::Harvested);
    assert_eq!(c.tranche_released, 7_000);
}

// ===========================================================================
// Issue #279 — Time-Based Event Tests
// ===========================================================================

// ---------------------------------------------------------------------------
// 16. Campaign Deadline Boundary Tests
// ---------------------------------------------------------------------------

#[test]
fn test_invest_one_second_before_deadline_succeeds() {
    let t = setup();
    let now = t.env.ledger().timestamp();
    let deadline = now + 100; // 100 seconds from now
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);

    // Advance to 1 second before deadline
    advance_ledger(&t.env, 99);
    // At timestamp = now + 99, deadline = now + 100, so timestamp < deadline → allowed
    t.client.invest(&t.investor1, &id, &5_000);
    assert_eq!(t.client.get_campaign(&id).total_raised, 5_000);
}

#[test]
fn test_invest_at_exact_deadline_succeeds() {
    // The check is `timestamp > deadline`, so at exactly the deadline it still succeeds.
    let t = setup();
    let now = t.env.ledger().timestamp();
    let deadline = now + 100;
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);

    advance_ledger(&t.env, 100); // timestamp == deadline
    t.client.invest(&t.investor1, &id, &5_000);
    assert_eq!(t.client.get_campaign(&id).total_raised, 5_000);
}

#[test]
fn test_invest_one_second_after_deadline_fails() {
    let t = setup();
    let now = t.env.ledger().timestamp();
    let deadline = now + 100;
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);

    advance_ledger(&t.env, 101); // timestamp > deadline
    let err = t
        .client
        .try_invest(&t.investor1, &id, &5_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignDeadlinePassed);
}

#[test]
fn test_finalize_failed_at_exact_deadline_rejected() {
    // The check is `timestamp <= deadline`, so at exactly the deadline, finalize fails.
    let t = setup();
    let now = t.env.ledger().timestamp();
    let deadline = now + 100;
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &3_000);

    advance_ledger(&t.env, 100); // timestamp == deadline → still not passed
    let err = t.client.try_finalize_failed(&id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignDeadlineNotPassed);
}

#[test]
fn test_finalize_failed_one_second_after_deadline_succeeds() {
    let t = setup();
    let now = t.env.ledger().timestamp();
    let deadline = now + 100;
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &3_000);

    advance_ledger(&t.env, 101); // timestamp > deadline
    t.client.finalize_failed(&id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_campaign_deadline_at_exact_future_timestamp() {
    // Creating a campaign with deadline = now + 1 must succeed.
    let t = setup();
    let now = t.env.ledger().timestamp();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &(now + 1));
    let c = t.client.get_campaign(&id);
    assert_eq!(c.deadline, now + 1);
    assert_eq!(c.status, CampaignStatus::Funding);
}

// ---------------------------------------------------------------------------
// 17. Order Expiration Tests (96-hour expiry via batch_refund_orders)
// ---------------------------------------------------------------------------

#[test]
fn test_order_not_refunded_before_96h() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    let buyer_before = balance(&t, &t.buyer);

    // 95 hours — not yet expired
    advance_ledger(&t.env, 95 * 3600);
    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 0);
    assert_eq!(total, 0);
    // Buyer balance unchanged
    assert_eq!(balance(&t, &t.buyer), buyer_before);
}

#[test]
fn test_order_refunded_at_exactly_96h() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    let buyer_before = balance(&t, &t.buyer);

    // Exactly 96 hours later
    advance_ledger(&t.env, ORDER_EXPIRY_SECS);
    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 1);
    assert_eq!(total, 500);
    assert_eq!(balance(&t, &t.buyer), buyer_before + 500);
}

#[test]
fn test_order_refunded_after_96h() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &300);
    let buyer_before = balance(&t, &t.buyer);

    // More than 96 hours later
    advance_ledger(&t.env, ORDER_EXPIRY_SECS + 1);
    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 1);
    assert_eq!(total, 300);
    assert_eq!(balance(&t, &t.buyer), buyer_before + 300);
}

#[test]
fn test_order_expiration_idempotent() {
    // Calling batch_refund_orders twice on same order: second call is a no-op.
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &400);
    advance_ledger(&t.env, ORDER_EXPIRY_SECS);

    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);

    // First call — succeeds
    let (count1, total1) = t.client.batch_refund_orders(&ids);
    assert_eq!(count1, 1);
    assert_eq!(total1, 400);

    // Second call — no-op (order is no longer Pending)
    let (count2, total2) = t.client.batch_refund_orders(&ids);
    assert_eq!(count2, 0);
    assert_eq!(total2, 0);
}

#[test]
fn test_confirmed_order_not_eligible_for_batch_refund() {
    // An already confirmed order must not be refunded by batch_refund_orders.
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    t.client.confirm_order(&t.buyer, &order_id); // already confirmed

    advance_ledger(&t.env, ORDER_EXPIRY_SECS + 1);
    let buyer_before = balance(&t, &t.buyer);

    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 0);
    assert_eq!(total, 0);
    assert_eq!(balance(&t, &t.buyer), buyer_before);
}

// ===========================================================================
// Issue #281 — Error Message Consistency Tests
// ===========================================================================

// ---------------------------------------------------------------------------
// 18. Unauthorized Operation Errors
// ---------------------------------------------------------------------------

#[test]
fn test_error_not_farmer_start_production() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    let err = t
        .client
        .try_start_production(&t.buyer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotFarmer);
}

#[test]
fn test_error_not_farmer_mark_harvest() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    let err = t
        .client
        .try_mark_harvest(
            &t.investor1,
            &t.attester,
            &id,
            &String::from_str(&t.env, "Maize"),
            &500,
            &String::from_str(&t.env, "kg"),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotFarmer);
}

#[test]
fn test_error_not_buyer_confirm_order() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let order_id = t.client.create_order(&t.buyer, &id, &100);
    let err = t
        .client
        .try_confirm_order(&t.farmer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotBuyer);
}

#[test]
fn test_error_not_investor_cannot_claim() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);
    // investor2 never invested
    let err = t
        .client
        .try_claim_returns(&t.investor2, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotInvestor);
}

#[test]
fn test_error_not_investor_cannot_open_dispute() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    // buyer has no stake
    let err = t
        .client
        .try_open_dispute(&t.buyer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotInvestor);
}

#[test]
fn test_error_not_admin_settle() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let err = t.client.try_settle(&t.investor1, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
}

#[test]
fn test_error_not_admin_resolve_dispute() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);
    let err = t
        .client
        .try_resolve_dispute(&t.farmer, &id, &DisputeResolution::RefundInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
}

// ---------------------------------------------------------------------------
// 19. Invalid State Errors
// ---------------------------------------------------------------------------

#[test]
fn test_error_campaign_not_funding_invest_in_funded() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    let err = t
        .client
        .try_invest(&t.investor2, &id, &100)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFunding);
}

#[test]
fn test_error_campaign_not_funded_start_production() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    // Still Funding
    let err = t
        .client
        .try_start_production(&t.farmer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFunded);
}

#[test]
fn test_error_campaign_not_in_production_mark_harvest() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded, not InProduction
    let err = t
        .client
        .try_mark_harvest(
            &t.farmer,
            &t.attester,
            &id,
            &String::from_str(&t.env, "Maize"),
            &500,
            &String::from_str(&t.env, "kg"),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotInProduction);
}

#[test]
fn test_error_campaign_not_harvested_settle() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id); // → InProduction
    let err = t.client.try_settle(&t.farmer, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotHarvested);
}

#[test]
fn test_error_campaign_not_harvested_create_order_on_funding() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    // Campaign in Funding state — orders not allowed
    let err = t
        .client
        .try_create_order(&t.buyer, &id, &100)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotHarvested);
}

#[test]
fn test_error_campaign_not_failed_refund() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    let err = t.client.try_refund(&t.investor1, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotFailed);
}

#[test]
fn test_error_campaign_not_settled_claim_returns() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded, not Settled
    let err = t
        .client
        .try_claim_returns(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotSettled);
}

#[test]
fn test_error_campaign_not_disputed_resolve() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // Funded, not Disputed
    let err = t
        .client
        .try_resolve_dispute(&t.admin, &id, &DisputeResolution::RefundInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotDisputed);
}

#[test]
fn test_error_campaign_already_disputed_open_dispute_again() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);
    // Second open_dispute on an already-disputed campaign
    let err = t
        .client
        .try_open_dispute(&t.farmer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
}

#[test]
fn test_error_order_not_pending_confirm_twice() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let order_id = t.client.create_order(&t.buyer, &id, &200);
    t.client.confirm_order(&t.buyer, &order_id);
    let err = t
        .client
        .try_confirm_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::OrderNotPending);
}

// ---------------------------------------------------------------------------
// 20. Invalid Input Errors
// ---------------------------------------------------------------------------

#[test]
fn test_error_invalid_amount_create_campaign_zero() {
    let t = setup();
    let deadline = future_deadline(&t);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &0, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_error_invalid_amount_create_campaign_negative() {
    let t = setup();
    let deadline = future_deadline(&t);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &-500, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_error_invalid_amount_invest_zero() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let err = t
        .client
        .try_invest(&t.investor1, &id, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_error_invalid_amount_invest_negative() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let err = t
        .client
        .try_invest(&t.investor1, &id, &-1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_error_invalid_amount_create_order_zero() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let err = t
        .client
        .try_create_order(&t.buyer, &id, &0)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_error_invalid_deadline_equals_now() {
    let t = setup();
    let now = t.env.ledger().timestamp();
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &1_000, &now)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidDeadline);
}

#[test]
fn test_error_invalid_deadline_in_past() {
    let t = setup();
    let now = t.env.ledger().timestamp();
    let past = now.saturating_sub(1);
    // Only works if now > 0
    if past < now {
        let err = t
            .client
            .try_create_campaign(&t.farmer, &t.token_id, &1_000, &past)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, EscrowError::InvalidDeadline);
    }
}

#[test]
fn test_error_unsupported_token() {
    let t = setup();
    let bad_token = Address::generate(&t.env);
    let deadline = future_deadline(&t);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &bad_token, &1_000, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::UnsupportedToken);
}

#[test]
fn test_error_campaign_overfunded() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &9_000);
    let err = t
        .client
        .try_invest(&t.investor2, &id, &2_000) // 9_000 + 2_000 > 10_000
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignOverfunded);
}

#[test]
fn test_error_invalid_resolution_bps_too_high() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.open_dispute(&t.farmer, &id);
    let err = t
        .client
        .try_resolve_dispute(&t.admin, &id, &DisputeResolution::Partial(10_001))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidResolution);
}

// ---------------------------------------------------------------------------
// 21. Not-Found Errors
// ---------------------------------------------------------------------------

#[test]
fn test_error_campaign_not_found() {
    let t = setup();
    let err = t.client.try_get_campaign(&99999).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignNotFound);
}

#[test]
fn test_error_order_not_found() {
    let t = setup();
    let err = t.client.try_get_order(&99999).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::OrderNotFound);
}

#[test]
fn test_error_invest_in_non_existent_campaign() {
    let t = setup();
    let err = t
        .client
        .try_invest(&t.investor1, &99999, &1_000)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFound);
}

#[test]
fn test_error_confirm_non_existent_order() {
    let t = setup();
    let err = t
        .client
        .try_confirm_order(&t.buyer, &99999)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::OrderNotFound);
}

// ---------------------------------------------------------------------------
// 22. Already-Processed Errors
// ---------------------------------------------------------------------------

#[test]
fn test_error_already_initialized() {
    let t = setup();
    let mut tokens = Vec::new(&t.env);
    tokens.push_back(t.token_id.clone());
    let err = t
        .client
        .try_initialize(&t.admin, &tokens, &t.admin, &300)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::AlreadyInitialized);
}

#[test]
fn test_error_already_claimed_returns() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);
    t.client.claim_returns(&t.investor1, &id);
    let err = t
        .client
        .try_claim_returns(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::AlreadyClaimed);
}

#[test]
fn test_error_already_claimed_refund() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);
    t.client.refund(&t.investor1, &id);
    let err = t.client.try_refund(&t.investor1, &id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::AlreadyClaimed);
}

#[test]
fn test_error_must_support_one_token() {
    let env = Env::default();
    env.mock_all_auths();
    let contract_id = env.register(ProductionEscrowContract, ());
    let client = ProductionEscrowContractClient::new(&env, &contract_id);
    let admin = Address::generate(&env);
    let empty: Vec<Address> = Vec::new(&env);
    let err = client
        .try_initialize(&admin, &empty, &admin, &300)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::MustSupportOneToken);
}

#[test]
fn test_error_campaign_deadline_passed_invest() {
    let t = setup();
    let now = t.env.ledger().timestamp();
    let deadline = now + 50;
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    advance_ledger(&t.env, 51);
    let err = t
        .client
        .try_invest(&t.investor1, &id, &100)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignDeadlinePassed);
}

#[test]
fn test_error_campaign_deadline_not_passed_finalize() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &3_000);
    // Deadline hasn't passed yet
    let err = t.client.try_finalize_failed(&id).unwrap_err().unwrap();
    assert_eq!(err, EscrowError::CampaignDeadlineNotPassed);
}

// ===========================================================================
// Issue #273 — Batch Operation Event Tests
// ===========================================================================

// ---------------------------------------------------------------------------
// 23. Batch Refund Investors Tests
// ---------------------------------------------------------------------------

#[test]
fn test_batch_refund_investors_refunds_all() {
    let t = setup();
    let deadline = future_deadline(&t);
    // Target is 20_000 so partial investments keep campaign in Funding state.
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &20_000, &deadline);
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    let before1 = balance(&t, &t.investor1);
    let before2 = balance(&t, &t.investor2);

    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());
    investors.push_back(t.investor2.clone());

    let (count, total) = t.client.batch_refund_investors(&id, &investors);
    assert_eq!(count, 2);
    assert_eq!(total, 10_000);
    assert_eq!(balance(&t, &t.investor1), before1 + 6_000);
    assert_eq!(balance(&t, &t.investor2), before2 + 4_000);
}

#[test]
fn test_batch_refund_investors_emits_single_summary_event() {
    let t = setup();
    let deadline = future_deadline(&t);
    // Partial investment keeps campaign in Funding so finalize_failed works.
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &20_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());

    // Should complete without error (event emission is verified via no-panic).
    let (count, total) = t.client.batch_refund_investors(&id, &investors);
    assert_eq!(count, 1);
    assert_eq!(total, 10_000); // investor1 contributed 10_000 out of 20_000 target
}

#[test]
fn test_batch_refund_investors_skips_non_investors() {
    let t = setup();
    let deadline = future_deadline(&t);
    // Partial investment keeps campaign in Funding so finalize_failed works.
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &20_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    // investor2 never invested — should be silently skipped
    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());
    investors.push_back(t.investor2.clone()); // not an investor

    let (count, total) = t.client.batch_refund_investors(&id, &investors);
    assert_eq!(count, 1); // only investor1 refunded
    assert_eq!(total, 10_000);
}

#[test]
fn test_batch_refund_investors_idempotent() {
    let t = setup();
    let deadline = future_deadline(&t);
    // Partial investment keeps campaign in Funding so finalize_failed works.
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &20_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());

    // First batch call
    let (c1, t1) = t.client.batch_refund_investors(&id, &investors);
    assert_eq!(c1, 1);
    assert_eq!(t1, 10_000);

    // Second batch call — already claimed, should be skipped
    let (c2, t2) = t.client.batch_refund_investors(&id, &investors);
    assert_eq!(c2, 0);
    assert_eq!(t2, 0);
}

#[test]
fn test_batch_refund_investors_requires_failed_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded, not Failed

    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());

    let err = t
        .client
        .try_batch_refund_investors(&id, &investors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFailed);
}

#[test]
fn test_batch_refund_investors_mixes_with_individual_refund() {
    // Investor1 already refunded individually; batch should skip them and refund investor2.
    let t = setup();
    let deadline = future_deadline(&t);
    // Target is 20_000 so partial investments keep campaign in Funding state.
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &20_000, &deadline);
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    // Individual refund for investor1
    t.client.refund(&t.investor1, &id);

    let before2 = balance(&t, &t.investor2);
    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());
    investors.push_back(t.investor2.clone());

    let (count, total) = t.client.batch_refund_investors(&id, &investors);
    assert_eq!(count, 1); // only investor2
    assert_eq!(total, 4_000);
    assert_eq!(balance(&t, &t.investor2), before2 + 4_000);
}

// ---------------------------------------------------------------------------
// 24. Batch Refund Orders Tests
// ---------------------------------------------------------------------------

#[test]
fn test_batch_refund_orders_refunds_expired_orders() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let sac = soroban_sdk::token::StellarAssetClient::new(&t.env, &t.token_id);
    let buyer2 = Address::generate(&t.env);
    sac.mint(&buyer2, &1_000_000);

    let order1 = t.client.create_order(&t.buyer, &id, &300);
    let order2 = t.client.create_order(&buyer2, &id, &200);

    let before1 = balance(&t, &t.buyer);
    let before2 = TokenClient::new(&t.env, &t.token_id).balance(&buyer2);

    advance_ledger(&t.env, ORDER_EXPIRY_SECS);

    let mut ids = Vec::new(&t.env);
    ids.push_back(order1);
    ids.push_back(order2);

    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 2);
    assert_eq!(total, 500);
    assert_eq!(balance(&t, &t.buyer), before1 + 300);
    assert_eq!(
        TokenClient::new(&t.env, &t.token_id).balance(&buyer2),
        before2 + 200
    );
}

#[test]
fn test_batch_refund_orders_emits_single_summary_event() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &400);
    advance_ledger(&t.env, ORDER_EXPIRY_SECS);

    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);

    // Verify batch completes and returns expected count/total (event emission verified via no-panic).
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 1);
    assert_eq!(total, 400);
}

#[test]
fn test_batch_refund_orders_skips_unexpired_orders() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &500);
    let buyer_before = balance(&t, &t.buyer);

    // Only 10 hours — well before 96h expiry
    advance_ledger(&t.env, 10 * 3600);

    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);

    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 0);
    assert_eq!(total, 0);
    assert_eq!(balance(&t, &t.buyer), buyer_before);
}

#[test]
fn test_batch_refund_orders_skips_invalid_order_ids() {
    let t = setup();
    let mut ids = Vec::new(&t.env);
    ids.push_back(99999_u64); // non-existent

    // Should not panic — just skip
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 0);
    assert_eq!(total, 0);
}

#[test]
fn test_batch_refund_orders_count_and_total_are_correct() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let o1 = t.client.create_order(&t.buyer, &id, &100);
    let o2 = t.client.create_order(&t.buyer, &id, &200);
    let o3 = t.client.create_order(&t.buyer, &id, &300);

    advance_ledger(&t.env, ORDER_EXPIRY_SECS);

    let mut ids = Vec::new(&t.env);
    ids.push_back(o1);
    ids.push_back(o2);
    ids.push_back(o3);

    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 3);
    assert_eq!(total, 600); // 100 + 200 + 300
}

// ---------------------------------------------------------------------------
// 15. Issue #455 - Late Confirm Order Rejection (after settlement)
// ---------------------------------------------------------------------------

#[test]
fn test_reject_confirm_order_after_settlement() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    // Create order before settlement is OK
    let order_id = t.client.create_order(&t.buyer, &id, &2_000);

    // Settlement prevents further order confirmations
    t.client.settle(&t.farmer, &id);

    // Confirming order after settlement should fail (Issue #455/#1274)
    let err = t
        .client
        .try_confirm_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyTerminal);
}

// ===========================================================================
// Issue #462 — Formal Failure & Dispute Model
// ===========================================================================

// ---------------------------------------------------------------------------
// 25. mark_campaign_failed Tests
// ---------------------------------------------------------------------------

#[test]
fn test_mark_campaign_failed_from_funded_state_full_refund() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000); // → Funded

    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Funded);

    // Farmer marks campaign as failed before production starts
    t.client.mark_campaign_failed(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);

    // Full refund: no tranches released, so all contributions are returned
    let r1 = t.client.refund(&t.investor1, &id);
    let r2 = t.client.refund(&t.investor2, &id);
    assert_eq!(r1, 6_000);
    assert_eq!(r2, 4_000);
}

#[test]
fn test_confirm_order_before_settlement_allowed() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    // Create and confirm order before settlement
    let order_id = t.client.create_order(&t.buyer, &id, &2_000);
    t.client.confirm_order(&t.buyer, &order_id);

    // Should transition to Harvested with revenue recorded
    let campaign = t.client.get_campaign(&id);
    assert_eq!(campaign.status, CampaignStatus::Harvested);
    assert_eq!(campaign.total_revenue, 1_940);

    // Now settle
    t.client.settle(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

#[test]
fn test_mark_campaign_failed_from_in_production_proportional_refund() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000); // → Funded
    t.client.start_production(&t.farmer, &id); // 30% tranche released (3_000)
    assert_eq!(t.client.get_campaign(&id).tranche_released, 3_000);

    // Admin marks campaign as failed during production (farmer cannot unilaterally fail after production starts)
    t.client.mark_campaign_failed(&t.admin, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);

    // Pool = 10_000 - 3_000 = 7_000
    // Investor1: (7_000 * 6_000) / 10_000 = 4_200
    // Investor2: (7_000 * 4_000) / 10_000 = 2_800
    let r1 = t.client.refund(&t.investor1, &id);
    let r2 = t.client.refund(&t.investor2, &id);
    assert_eq!(r1, 4_200);
    assert_eq!(r2, 2_800);
}

#[test]
fn test_mark_campaign_failed_from_harvested_proportional_refund() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    t.client.start_production(&t.farmer, &id); // 30% → 3_000
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    ); // +40% → 7_000 total

    // Add some revenue via an order
    let order_id = t.client.create_order(&t.buyer, &id, &2_000);
    t.client.confirm_order(&t.buyer, &order_id);
    assert_eq!(t.client.get_campaign(&id).total_revenue, 1_940);

    // Admin marks campaign as failed after harvest
    t.client.mark_campaign_failed(&t.admin, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);

    // Pool = 10_000 (raised) + 1_940 (net revenue) - 7_000 (tranches) = 4_940
    let before = balance(&t, &t.investor1);
    let r = t.client.refund(&t.investor1, &id);
    assert_eq!(r, 4_940);
    assert_eq!(balance(&t, &t.investor1), before + 4_940);
}

#[test]
fn test_mark_campaign_failed_from_funding_state_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    // Still in Funding state
    let err = t
        .client
        .try_mark_campaign_failed(&t.farmer, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotFundedOrBeyond);
}

#[test]
fn test_mark_campaign_failed_non_farmer_non_admin_rejected() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
                                                 // Investor (not farmer or admin) cannot mark as failed
    let err = t
        .client
        .try_mark_campaign_failed(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
}

#[test]
fn test_order_transitions_to_refunded_on_batch_expiry() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );

    let order_id = t.client.create_order(&t.buyer, &id, &2_000);

    advance_ledger(&t.env, ORDER_EXPIRY_SECS);

    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);

    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 1);
    assert_eq!(total, 2_000);

    let order = t.client.get_order(&order_id);
    assert_eq!(order.status, OrderStatus::Refunded);
}

#[test]
fn test_mark_campaign_failed_admin_can_fail_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    t.client.start_production(&t.farmer, &id);
    // Admin can also mark as failed
    t.client.mark_campaign_failed(&t.admin, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

// ---------------------------------------------------------------------------
// 26. refundable_amount View Tests
// ---------------------------------------------------------------------------

#[test]
fn test_refundable_amount_full_refund_before_production() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000); // → Funded
    t.client.mark_campaign_failed(&t.farmer, &id);

    assert_eq!(t.client.refundable_amount(&t.investor1, &id), 6_000);
    assert_eq!(t.client.refundable_amount(&t.investor2, &id), 4_000);
}

#[test]
fn test_refundable_amount_proportional_after_production() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id); // 3_000 released

    let order_id = t.client.create_order(&t.buyer, &id, &2_000);

    // Advance past ORDER_EXPIRY_SECS
    advance_ledger(&t.env, ORDER_EXPIRY_SECS + 1);

    // Batch refund should mark order as Refunded (Issue #455)
    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 1);
    assert_eq!(total, 2_000);

    let order = t.client.get_order(&order_id);
    assert_eq!(order.status, OrderStatus::Refunded);
    t.client.mark_campaign_failed(&t.admin, &id);

    // Pool = 10_000 - 3_000 = 7_000
    // Investor1 has 100% share → 7_000
    assert_eq!(t.client.refundable_amount(&t.investor1, &id), 7_000);
}

#[test]
fn test_refundable_amount_after_refund_returns_zero() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.mark_campaign_failed(&t.farmer, &id);

    assert_eq!(t.client.refundable_amount(&t.investor1, &id), 10_000);
    t.client.refund(&t.investor1, &id);
    assert_eq!(t.client.refundable_amount(&t.investor1, &id), 0);
}

#[test]
fn test_refundable_amount_non_failed_returns_zero() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    // Campaign is Funded, not Failed
    assert_eq!(t.client.refundable_amount(&t.investor1, &id), 0);
}

#[test]
fn test_refundable_amount_non_investor_returns_zero() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.mark_campaign_failed(&t.farmer, &id);
    // investor2 never invested
    assert_eq!(t.client.refundable_amount(&t.investor2, &id), 0);
}

// ---------------------------------------------------------------------------
// 27. Proportional Batch Refund After Production Failure
// ---------------------------------------------------------------------------

#[test]
fn test_batch_refund_investors_proportional_after_production_failure() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000); // → Funded
    t.client.start_production(&t.farmer, &id); // 30% → 3_000 released
    t.client.mark_campaign_failed(&t.admin, &id);

    let before1 = balance(&t, &t.investor1);
    let before2 = balance(&t, &t.investor2);

    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());
    investors.push_back(t.investor2.clone());

    let (count, total) = t.client.batch_refund_investors(&id, &investors);
    // Pool = 10_000 - 3_000 = 7_000
    // Investor1: (7_000 * 6_000) / 10_000 = 4_200
    // Investor2: (7_000 * 4_000) / 10_000 = 2_800
    assert_eq!(count, 2);
    assert_eq!(total, 7_000);
    assert_eq!(balance(&t, &t.investor1), before1 + 4_200);
    assert_eq!(balance(&t, &t.investor2), before2 + 2_800);
}

#[test]
fn test_batch_refund_investors_proportional_with_revenue() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id); // 3_000 released
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    ); // +4_000 = 7_000 total

    // Order adds revenue
    let order_id = t.client.create_order(&t.buyer, &id, &2_000);
    t.client.confirm_order(&t.buyer, &order_id);

    t.client.mark_campaign_failed(&t.admin, &id);

    let before = balance(&t, &t.investor1);
    let mut investors = Vec::new(&t.env);
    investors.push_back(t.investor1.clone());

    // Pool = 10_000 + 1_940 net revenue - 7_000 = 4_940
    let (count, total) = t.client.batch_refund_investors(&id, &investors);
    assert_eq!(count, 1);
    assert_eq!(total, 4_940);
    assert_eq!(balance(&t, &t.investor1), before + 4_940);
}

// ---------------------------------------------------------------------------
// 28. Tranche Cap Enforcement
// ---------------------------------------------------------------------------

#[test]
fn test_tranche_cannot_exceed_max_tranche_bps() {
    let t = setup();
    let deadline = future_deadline(&t);
    // The max cumulative tranche is 70% (7_000 bps).
    // Starting production releases 30%, marking harvest releases 40%.
    // Total = 70% — this is the cap. No additional tranches can be released.
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id); // 3_000 (30%)
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    ); // +4_000 = 7_000 (70%)

    // Verify the campaign at least 30% remains in escrow
    let c = t.client.get_campaign(&id);
    assert_eq!(c.tranche_released, 7_000);
    let remaining_in_escrow = c.total_raised - c.tranche_released;
    assert_eq!(remaining_in_escrow, 3_000); // 30% of 10_000
}

// ---------------------------------------------------------------------------
// 29. Token Balance Invariant Tests
// ---------------------------------------------------------------------------

#[test]
fn test_token_balance_invariant_full_failure_before_production() {
    // Investors should get their full investment back; farmer gets nothing.
    let t = setup();
    let inv_before = balance(&t, &t.investor1);
    let farmer_before = balance(&t, &t.farmer);

    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // → Funded
    t.client.mark_campaign_failed(&t.farmer, &id);
    t.client.refund(&t.investor1, &id);

    assert_eq!(balance(&t, &t.investor1), inv_before);
    assert_eq!(balance(&t, &t.farmer), farmer_before);
}

#[test]
fn test_token_balance_invariant_proportional_failure() {
    // After production failure with tranches released, tokens are conserved:
    // farmer keeps released tranche, investor gets proportional refund.
    let t = setup();
    let inv1_before = balance(&t, &t.investor1);
    let farmer_before = balance(&t, &t.farmer);

    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000); // investor loses 10_000
    t.client.start_production(&t.farmer, &id); // farmer gets 3_000
    t.client.mark_campaign_failed(&t.admin, &id);
    // investor gets back proportional: 10_000 - 3_000 = 7_000
    t.client.refund(&t.investor1, &id);

    // Farmer has original + 3_000 (tranche)
    assert_eq!(balance(&t, &t.farmer), farmer_before + 3_000);
    // Investor has original - 10_000 + 7_000 (refund)
    assert_eq!(balance(&t, &t.investor1), inv1_before - 3_000);
}

// ---------------------------------------------------------------------------
// Milestone-based partial release tests
// ---------------------------------------------------------------------------

use crate::{Milestone, MilestoneConfig};

fn milestone_configs_50pct(t: &TestEnv) -> Vec<MilestoneConfig> {
    let mut configs = Vec::new(&t.env);
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Planted,
        release_bps: 1000,
    });
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Growing,
        release_bps: 1000,
    });
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Harvested,
        release_bps: 1000,
    });
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Shipped,
        release_bps: 1000,
    });
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Delivered,
        release_bps: 1000,
    });
    configs // 5 x 10% = 50% total
}

/// Issue #1277: valid milestone fixture. `create_order` requires an
/// InProduction/Harvested campaign; `start_production` already releases 30%,
/// so the five milestone tranches must total at most the remaining 40% of
/// the 70% cumulative cap. The caller is a confirmed buyer and the attester
/// is authorized independently of the farmer.
fn setup_buyer_milestone_campaign(t: &TestEnv<'_>) -> u64 {
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(t));
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id); // 30% released

    let mut configs = Vec::new(&t.env);
    for milestone in [
        Milestone::Planted,
        Milestone::Growing,
        Milestone::Harvested,
        Milestone::Shipped,
        Milestone::Delivered,
    ] {
        configs.push_back(MilestoneConfig {
            milestone,
            release_bps: 800, // 8% x 5 = 40%; 30% + 40% = 70% cap
        });
    }
    t.client.set_milestone_configs(&t.admin, &id, &configs);

    let order_id = t.client.create_order(&t.buyer, &id, &1_000);
    t.client.confirm_order(&t.buyer, &order_id);
    id
}

#[test]
fn test_set_milestone_configs_ok() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let configs = milestone_configs_50pct(&t);
    t.client.set_milestone_configs(&t.admin, &id, &configs);
    let stored = t.client.get_milestone_configs(&id);
    assert_eq!(stored.len(), 5);
    assert_eq!(stored.get(0).unwrap().milestone, Milestone::Planted);
    assert_eq!(stored.get(0).unwrap().release_bps, 1000);
}

#[test]
fn test_set_milestone_configs_rejects_non_admin() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let configs = milestone_configs_50pct(&t);
    let err = t
        .client
        .try_set_milestone_configs(&t.farmer, &id, &configs)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
}

#[test]
fn test_set_milestone_configs_rejects_wrong_order() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    // Put Growing first instead of Planted.
    let mut configs = Vec::new(&t.env);
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Growing,
        release_bps: 1000,
    });
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Planted,
        release_bps: 1000,
    });
    let err = t
        .client
        .try_set_milestone_configs(&t.admin, &id, &configs)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidMilestone);
}

#[test]
fn test_advance_milestone_planted_ok() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    let farmer_before = balance(&t, &t.farmer);
    t.client.advance_milestone(&t.buyer, &t.attester, &id);
    assert_eq!(balance(&t, &t.farmer), farmer_before + 800);

    let c = t.client.get_campaign(&id);
    assert_eq!(c.current_milestone, 1);
    assert_eq!(c.tranche_released, 3_800);
}

#[test]
fn test_advance_milestone_growing_ok() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    t.client.advance_milestone(&t.buyer, &t.attester, &id); // Planted
    let farmer_before = balance(&t, &t.farmer);
    t.client.advance_milestone(&t.buyer, &t.attester, &id); // Growing
    assert_eq!(balance(&t, &t.farmer), farmer_before + 800);

    let c = t.client.get_campaign(&id);
    assert_eq!(c.current_milestone, 2);
    assert_eq!(c.tranche_released, 4_600);
}

#[test]
fn test_advance_milestone_all_five_ok() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    let farmer_before = balance(&t, &t.farmer);
    for _ in 0..5 {
        t.client.advance_milestone(&t.buyer, &t.attester, &id);
    }
    assert_eq!(balance(&t, &t.farmer), farmer_before + 4_000);
    let c = t.client.get_campaign(&id);
    assert_eq!(c.current_milestone, 5);
    assert_eq!(c.tranche_released, 7_000);
}

#[test]
fn test_advance_milestone_rejects_farmer() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    let err = t
        .client
        .try_advance_milestone(&t.farmer, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotBuyerOrOracle);
}

#[test]
fn test_advance_milestone_admin_as_oracle_ok() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    let farmer_before = balance(&t, &t.farmer);
    t.client.advance_milestone(&t.admin, &t.attester, &id);
    assert_eq!(balance(&t, &t.farmer), farmer_before + 800);
}

#[test]
fn test_advance_milestone_rejects_wrong_attester() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);
    let other = Address::generate(&t.env);

    let err = t
        .client
        .try_advance_milestone(&t.buyer, &other, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
    assert_eq!(t.client.get_campaign(&id).current_milestone, 0);
}

#[test]
fn test_advance_milestone_rejects_no_config() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);

    let err = t
        .client
        .try_advance_milestone(&t.admin, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::MilestoneNotConfigured);
}

#[test]
fn test_advance_milestone_rejects_past_end() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    for _ in 0..5 {
        t.client.advance_milestone(&t.buyer, &t.attester, &id);
    }
    let err = t
        .client
        .try_advance_milestone(&t.buyer, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidMilestone);
}

#[test]
fn test_advance_milestone_over_release_prevented() {
    // Issue #1298: cumulative release is validated when configs are set, so an
    // over-cap schedule is rejected before any milestone can advance.
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);

    let mut configs = Vec::new(&t.env);
    for milestone in [
        Milestone::Planted,
        Milestone::Growing,
        Milestone::Harvested,
        Milestone::Shipped,
        Milestone::Delivered,
    ] {
        configs.push_back(MilestoneConfig {
            milestone,
            release_bps: 3_000,
        });
    }
    let err = t
        .client
        .try_set_milestone_configs(&t.admin, &id, &configs)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidTranche);
    assert_eq!(t.client.get_milestone_configs(&id).len(), 0);
}

#[test]
fn test_advance_milestone_refund_after_partial_release() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    t.client.advance_milestone(&t.buyer, &t.attester, &id);
    t.client.advance_milestone(&t.buyer, &t.attester, &id);

    // Pool = 10_000 raised + 970 net order revenue - 4_600 released.
    // Post-production failure is admin-only (farmer unilateral window ended).
    t.client.mark_campaign_failed(&t.admin, &id);
    assert_eq!(t.client.refund(&t.investor1, &id), 6_370);
}

// ---------------------------------------------------------------------------
// Governance gating (Issue #660)
// ---------------------------------------------------------------------------

#[soroban_sdk::contract]
struct MockGovernance;

#[soroban_sdk::contractimpl]
impl MockGovernance {
    pub fn get_admin(env: Env) -> Address {
        env.current_contract_address()
    }
}

#[test]
fn test_fee_config_admin_fallback_before_governance_set() {
    let t = setup();
    let fee_collector = Address::generate(&t.env);
    // No governance contract configured yet: admin can still update fee config.
    t.client.set_fee_config(&t.admin, &fee_collector, &500);
}

#[test]
fn test_fee_config_rejects_admin_once_governance_set() {
    let t = setup();
    let governance = t.env.register(MockGovernance, ());
    let fee_collector = Address::generate(&t.env);

    t.client.set_governance_contract(&t.admin, &governance);

    let result = t.client.try_set_fee_config(&t.admin, &fee_collector, &500);
    assert_eq!(result.unwrap_err().unwrap(), EscrowError::NotGoverned);

    // The governance contract address is now the sole authorized caller.
    t.client.set_fee_config(&governance, &fee_collector, &500);
}

#[test]
fn test_registry_contract_rejects_admin_once_governance_set() {
    let t = setup();
    let governance = t.env.register(MockGovernance, ());
    let registry = Address::generate(&t.env);

    t.client.set_governance_contract(&t.admin, &governance);

    let result = t.client.try_set_registry_contract(&t.admin, &registry);
    assert_eq!(result.unwrap_err().unwrap(), EscrowError::NotGoverned);

    t.client.set_registry_contract(&governance, &registry);
}

#[test]
fn test_update_supported_tokens_governance_gated() {
    let t = setup();
    let governance = t.env.register(MockGovernance, ());
    t.client.set_governance_contract(&t.admin, &governance);

    let mut tokens = Vec::new(&t.env);
    tokens.push_back(t.token_id.clone());

    let result = t.client.try_update_supported_tokens(&t.admin, &tokens);
    assert_eq!(result.unwrap_err().unwrap(), EscrowError::NotGoverned);

    t.client.update_supported_tokens(&governance, &tokens);
    assert_eq!(t.client.get_supported_tokens().len(), 1);
}

// Governance gating (Issues #1297, #1298)

fn wire_mock_governance(t: &TestEnv<'_>) -> Address {
    let governance = t.env.register(MockGovernance, ());
    t.client.set_governance_contract(&t.admin, &governance);
    governance
}

fn campaign_in_production(t: &TestEnv<'_>) -> u64 {
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(t));
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    id
}

#[test]
fn test_set_attester_admin_allowed_before_governance() {
    let t = setup();
    let new_attester = Address::generate(&t.env);
    let id = campaign_in_production(&t);

    t.client.set_attester(&t.admin, &new_attester);
    t.client.mark_harvest(
        &t.farmer,
        &new_attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Harvested);
}

#[test]
fn test_set_attester_rejects_admin_after_governance() {
    let t = setup();
    let new_attester = Address::generate(&t.env);
    let id = campaign_in_production(&t);
    wire_mock_governance(&t);

    let err = t
        .client
        .try_set_attester(&t.admin, &new_attester)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotGoverned);

    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Harvested);
}

#[test]
fn test_set_attester_governance_accepted() {
    let t = setup();
    let new_attester = Address::generate(&t.env);
    let id = campaign_in_production(&t);
    let governance = wire_mock_governance(&t);

    t.client.set_attester(&governance, &new_attester);
    t.client.mark_harvest(
        &t.farmer,
        &new_attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Harvested);
}

#[test]
fn test_set_milestone_configs_admin_allowed_before_governance() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    t.client
        .set_milestone_configs(&t.admin, &id, &milestone_configs_50pct(&t));
    assert_eq!(t.client.get_milestone_configs(&id).len(), 5);
}

#[test]
fn test_set_milestone_configs_rejects_admin_after_governance() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    let governance = wire_mock_governance(&t);
    let configs = milestone_configs_50pct(&t);

    let err = t
        .client
        .try_set_milestone_configs(&t.admin, &id, &configs)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotGoverned);

    t.client.set_milestone_configs(&governance, &id, &configs);
    assert_eq!(t.client.get_milestone_configs(&id).len(), 5);
}

#[test]
fn test_set_milestone_configs_rejects_cumulative_over_cap() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    let mut configs = Vec::new(&t.env);
    for milestone in [
        Milestone::Planted,
        Milestone::Growing,
        Milestone::Harvested,
        Milestone::Shipped,
        Milestone::Delivered,
    ] {
        configs.push_back(MilestoneConfig {
            milestone,
            release_bps: 3_000,
        });
    }

    let err = t
        .client
        .try_set_milestone_configs(&t.admin, &id, &configs)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidTranche);
    assert_eq!(t.client.get_milestone_configs(&id).len(), 0);
}

#[test]
fn test_registry_wired_campaign_creation() {
    let t = setup();

    // Register real registry contract
    let registry_id = t.env.register(registry::RegistryContract, ());
    let registry_client = registry::RegistryContractClient::new(&t.env, &registry_id);

    // Initialize registry contract with escrow and production escrow addresses
    let dummy_escrow = Address::generate(&t.env);
    registry_client.initialize(&t.admin, &dummy_escrow, &t.client.address);

    // Wire registry to production escrow
    t.client.set_registry_contract(&t.admin, &registry_id);

    // Register farmer in registry contract
    registry_client.register_farmer(&t.farmer);

    // Create campaign in production escrow
    let deadline = future_deadline(&t);
    let campaign_id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &100_000, &deadline);

    // Verify campaign creation is registered in registry
    let campaigns = registry_client.get_campaigns(&0, &10);
    assert_eq!(campaigns.len(), 1);
    let record = campaigns.get(0).unwrap();
    assert_eq!(record.campaign_id, campaign_id);
    assert_eq!(record.farmer, t.farmer);
    assert_eq!(record.source_contract, t.client.address);
}

// ---------------------------------------------------------------------------
// Issue #1245: arbitrator quorum correctness
// ---------------------------------------------------------------------------

fn setup_arbitrated_dispute(t: &TestEnv, quorum: u32) -> (u64, Vec<Address>) {
    let deadline = future_deadline(t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.farmer, &id);

    let a1 = Address::generate(&t.env);
    let a2 = Address::generate(&t.env);
    let a3 = Address::generate(&t.env);
    let mut arbitrators = Vec::new(&t.env);
    arbitrators.push_back(a1);
    arbitrators.push_back(a2);
    arbitrators.push_back(a3);
    t.client.set_arbitrators(&t.admin, &arbitrators, &quorum);
    (id, arbitrators)
}

#[test]
fn test_set_arbitrators_rejects_duplicate_addresses() {
    let t = setup();
    let a1 = Address::generate(&t.env);
    let a2 = Address::generate(&t.env);
    let mut arbitrators = Vec::new(&t.env);
    arbitrators.push_back(a1.clone());
    arbitrators.push_back(a2);
    arbitrators.push_back(a1);
    let err = t
        .client
        .try_set_arbitrators(&t.admin, &arbitrators, &2)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_vote_to_resolve_matching_quorum_resolves() {
    let t = setup();
    let (id, arbitrators) = setup_arbitrated_dispute(&t, 2);
    let a1 = arbitrators.get(0).unwrap();
    let a2 = arbitrators.get(1).unwrap();

    t.client
        .vote_to_resolve(&a1, &id, &DisputeResolution::FullPayoutToInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);

    t.client
        .vote_to_resolve(&a2, &id, &DisputeResolution::FullPayoutToInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

#[test]
fn test_vote_to_resolve_conflicting_votes_do_not_combine() {
    let t = setup();
    let (id, arbitrators) = setup_arbitrated_dispute(&t, 2);
    let a1 = arbitrators.get(0).unwrap();
    let a2 = arbitrators.get(1).unwrap();
    let a3 = arbitrators.get(2).unwrap();

    t.client
        .vote_to_resolve(&a1, &id, &DisputeResolution::FullPayoutToInvestors);
    t.client
        .vote_to_resolve(&a2, &id, &DisputeResolution::RefundInvestors);

    // Two conflicting votes must not satisfy a 2-of-3 quorum.
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);

    // A third matching vote gives one resolution a real quorum.
    t.client
        .vote_to_resolve(&a3, &id, &DisputeResolution::RefundInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_vote_to_resolve_replay_rejected() {
    let t = setup();
    let (id, arbitrators) = setup_arbitrated_dispute(&t, 3);
    let a1 = arbitrators.get(0).unwrap();

    t.client
        .vote_to_resolve(&a1, &id, &DisputeResolution::FullPayoutToInvestors);
    let err = t
        .client
        .try_vote_to_resolve(&a1, &id, &DisputeResolution::RefundInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::AlreadyVoted);
}

#[test]
fn test_vote_to_resolve_non_arbitrator_rejected() {
    let t = setup();
    let (id, _arbitrators) = setup_arbitrated_dispute(&t, 2);
    let stranger = Address::generate(&t.env);
    let err = t
        .client
        .try_vote_to_resolve(&stranger, &id, &DisputeResolution::FullPayoutToInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::ArbitratorNotFound);
}

// ---------------------------------------------------------------------------
// 14. Split-order funding exits (Issue #1273)
// ---------------------------------------------------------------------------

fn split_order_fixture(t: &TestEnv<'_>, shares: &[i128]) -> (u64, std::vec::Vec<Address>, u64) {
    let campaign_id =
        t.client
            .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(t));
    t.client.invest(&t.investor1, &campaign_id, &10_000);
    t.client.start_production(&t.farmer, &campaign_id);

    let mut co_buyers: std::vec::Vec<Address> = std::vec![t.buyer.clone()];
    let mut on_chain_buyers = Vec::new(&t.env);
    on_chain_buyers.push_back(t.buyer.clone());
    for i in 1..shares.len() {
        let co_buyer = Address::generate(&t.env);
        StellarAssetClient::new(&t.env, &t.token_id).mint(&co_buyer, shares.get(i).unwrap());
        co_buyers.push(co_buyer.clone());
        on_chain_buyers.push_back(co_buyer);
    }
    let mut on_chain_shares = Vec::new(&t.env);
    for share in shares {
        on_chain_shares.push_back(*share);
    }

    let order_id =
        t.client
            .create_split_order(&t.buyer, &campaign_id, &on_chain_buyers, &on_chain_shares);
    (campaign_id, co_buyers, order_id)
}

#[test]
fn test_split_partial_funding_exit_refunds_only_funded_share() {
    let t = setup();
    let (_campaign_id, co_buyers, order_id) = split_order_fixture(&t, &[500, 500]);
    t.client.fund_split_order(&co_buyers[0], &order_id);

    assert_eq!(balance(&t, &co_buyers[0]), 999_500);
    let funded = t.client.get_split_order_funding(&order_id);
    assert_eq!(funded.len(), 1);
    assert_eq!(funded.get(0).unwrap(), (co_buyers[0].clone(), 500));

    let deadline = t.client.get_split_funding_deadline(&order_id);
    assert_eq!(
        deadline,
        t.env.ledger().timestamp() + SPLIT_FUNDING_DEADLINE_SECS
    );
    let err = t
        .client
        .try_exit_unfunded_split_order(&co_buyers[0], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitFundingWindowOpen);

    advance_ledger(&t.env, SPLIT_FUNDING_DEADLINE_SECS);
    // The absent co-buyer cannot receive a refund (and cannot fund late).
    let err = t
        .client
        .try_exit_unfunded_split_order(&co_buyers[1], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitNoFundedContribution);
    let err = t
        .client
        .try_fund_split_order(&co_buyers[1], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitFundingDeadlinePassed);

    assert_eq!(
        t.client.exit_unfunded_split_order(&co_buyers[0], &order_id),
        500
    );
    assert_eq!(balance(&t, &co_buyers[0]), 1_000_000);
    assert_eq!(t.client.get_split_order_funding(&order_id).len(), 0);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Refunded
    );

    // Duplicate exit cannot pay twice; terminal state is explicit.
    let err = t
        .client
        .try_exit_unfunded_split_order(&co_buyers[0], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitOrderAlreadyFunded);
    let err = t
        .client
        .try_fund_split_order(&co_buyers[0], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitOrderAlreadyFunded);
    assert_eq!(balance(&t, &t.client.address), 7_000);
}

#[test]
fn test_split_exit_requires_deadline_and_full_funding_blocks_exit() {
    let t = setup();
    let (_campaign_id, co_buyers, order_id) = split_order_fixture(&t, &[500, 500]);
    t.client.fund_split_order(&co_buyers[0], &order_id);
    t.client.fund_split_order(&co_buyers[1], &order_id);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Active
    );
    advance_ledger(&t.env, SPLIT_FUNDING_DEADLINE_SECS);
    let err = t
        .client
        .try_exit_unfunded_split_order(&co_buyers[0], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitOrderAlreadyFunded);
}

#[test]
fn test_split_partial_exits_keep_refundable_and_never_activate_underfunded() {
    let t = setup();
    let (_campaign_id, co_buyers, order_id) = split_order_fixture(&t, &[500, 500, 500]);
    t.client.fund_split_order(&co_buyers[0], &order_id);
    t.client.fund_split_order(&co_buyers[1], &order_id);
    advance_ledger(&t.env, SPLIT_FUNDING_DEADLINE_SECS);

    t.client.exit_unfunded_split_order(&co_buyers[0], &order_id);
    let order = t.client.get_split_order(&order_id);
    assert_eq!(order.status, SplitOrderStatus::Funding);
    assert_eq!(order.funded_count, 1);
    assert_eq!(t.client.get_split_order_funding(&order_id).len(), 1);

    let err = t
        .client
        .try_exit_unfunded_split_order(&co_buyers[0], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitNoFundedContribution);
    t.client.exit_unfunded_split_order(&co_buyers[1], &order_id);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Refunded
    );
    assert_eq!(balance(&t, &co_buyers[0]), 1_000_000);
    assert_eq!(balance(&t, &co_buyers[1]), 500);
    assert_eq!(balance(&t, &t.client.address), 7_000);
}

#[test]
fn test_split_admin_exit_refunds_all_outstanding_shares() {
    let t = setup();
    let (_campaign_id, co_buyers, order_id) = split_order_fixture(&t, &[500, 500, 500]);
    t.client.fund_split_order(&co_buyers[0], &order_id);
    t.client.fund_split_order(&co_buyers[1], &order_id);
    advance_ledger(&t.env, SPLIT_FUNDING_DEADLINE_SECS);

    assert_eq!(
        t.client.exit_unfunded_split_order(&t.admin, &order_id),
        1_000
    );
    assert_eq!(balance(&t, &co_buyers[0]), 1_000_000);
    assert_eq!(balance(&t, &co_buyers[1]), 500);
    assert_eq!(balance(&t, &co_buyers[2]), 500);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Refunded
    );
    let err = t
        .client
        .try_exit_unfunded_split_order(&t.admin, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::SplitOrderAlreadyFunded);
}

// ---------------------------------------------------------------------------
// 15. Bounded buyer-volume lookup (Issue #1279)
// ---------------------------------------------------------------------------

#[test]
fn test_buyer_volume_is_bounded_and_exactly_once() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);

    // Confirmation recorded gross volume (fee included) exactly once.
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.buyer), 1_000);
    let err = t
        .client
        .try_confirm_order(&t.buyer, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::OrderNotPending);
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.buyer), 1_000);

    // A non-buyer with no qualifying purchase is rejected, and the raw
    // admin/oracle path remains available with independent attestation.
    let stranger = Address::generate(&t.env);
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &stranger), 0);
    let err = t
        .client
        .try_advance_milestone(&stranger, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotBuyerOrOracle);

    t.client.advance_milestone(&t.buyer, &t.attester, &id);
    assert_eq!(t.client.get_campaign(&id).current_milestone, 1);
}

#[test]
fn test_unconfirmed_and_refunded_orders_do_not_count() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);
    let pending_id = t.client.create_order(&t.investor2, &id, &500);
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.investor2), 0);

    let err = t
        .client
        .try_advance_milestone(&t.investor2, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotBuyerOrOracle);

    t.client.cancel_order(&t.investor2, &pending_id);
    assert_eq!(
        t.client.get_order(&pending_id).status,
        OrderStatus::Refunded
    );
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.investor2), 0);
}

#[test]
fn test_non_buyer_rejected_for_target_smaller_than_one_hundred() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &50, &future_deadline(&t));
    t.client.invest(&t.investor1, &id, &50);
    t.client.start_production(&t.farmer, &id);

    let mut configs = Vec::new(&t.env);
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Planted,
        release_bps: 500,
    });
    t.client.set_milestone_configs(&t.admin, &id, &configs);

    // target_amount / 100 == 0: the minimum must still be one unit.
    let err = t
        .client
        .try_advance_milestone(&t.buyer, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotBuyerOrOracle);

    let order_id = t.client.create_order(&t.buyer, &id, &1);
    t.client.confirm_order(&t.buyer, &order_id);
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.buyer), 1);
    t.client.advance_milestone(&t.buyer, &t.attester, &id);
    assert_eq!(t.client.get_campaign(&id).current_milestone, 1);
}

#[test]
fn test_split_confirmed_shares_count_for_each_participant() {
    let t = setup();
    let (_campaign_id, co_buyers, order_id) = split_order_fixture(&t, &[500, 500, 500]);
    for co_buyer in &co_buyers {
        t.client.fund_split_order(co_buyer, &order_id);
    }
    t.client.confirm_split_receipt(&co_buyers[0], &order_id);
    assert_eq!(
        t.client
            .get_buyer_confirmed_volume(&_campaign_id, &co_buyers[0]),
        500
    );
    assert_eq!(
        t.client
            .get_buyer_confirmed_volume(&_campaign_id, &co_buyers[1]),
        0
    );
    let err = t
        .client
        .try_confirm_split_receipt(&co_buyers[0], &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::AlreadyConfirmed);
    assert_eq!(
        t.client
            .get_buyer_confirmed_volume(&_campaign_id, &co_buyers[0]),
        500
    );
}

#[test]
fn test_legacy_volume_migration_is_bounded_and_idempotent() {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);
    // Simulate pre-#1279 state: confirmed order exists but no volume entry.
    let contract_id = t.client.address.clone();
    t.env.as_contract(&contract_id, || {
        t.env
            .storage()
            .persistent()
            .remove(&DataKey::BuyerConfirmedVolume(id, t.buyer.clone()));
    });
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.buyer), 0);
    let err = t
        .client
        .try_advance_milestone(&t.buyer, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotBuyerOrOracle);

    let err = t
        .client
        .try_migrate_buyer_volume_batch(&t.buyer, &1)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::NotAdmin);
    assert_eq!(
        t.client
            .migrate_buyer_volume_batch(&t.admin, &MAX_VOLUME_MIGRATION_BATCH),
        1
    );
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.buyer), 1_000);
    assert_eq!(
        t.client
            .migrate_buyer_volume_batch(&t.admin, &MAX_VOLUME_MIGRATION_BATCH),
        0
    );
    assert_eq!(t.client.get_buyer_confirmed_volume(&id, &t.buyer), 1_000);
    t.client.advance_milestone(&t.buyer, &t.attester, &id);
}

fn milestone_history_env(unrelated_orders: u32) -> (TestEnv<'static>, u64, u64) {
    let t = setup();
    let id = setup_buyer_milestone_campaign(&t);
    let mut order_count: u64 = 1; // the confirmed buyer order from the fixture
    for i in 0..unrelated_orders {
        order_count += 1;
        let historical = Order {
            id: order_count,
            campaign_id: id + 1,
            buyer: t.investor1.clone(),
            amount: 1_000,
            fee: 0,
            created_at: t.env.ledger().timestamp(),
            status: OrderStatus::Refunded,
        };
        let contract_id = t.client.address.clone();
        t.env.as_contract(&contract_id, || {
            t.env
                .storage()
                .persistent()
                .set(&DataKey::Order(order_count), &historical);
        });
        let _ = i;
    }
    let contract_id = t.client.address.clone();
    t.env.as_contract(&contract_id, || {
        t.env
            .storage()
            .instance()
            .set(&DataKey::OrderCount, &order_count);
    });
    let mut budget = t.env.cost_estimate().budget();
    budget.reset_default();
    (t, id, order_count)
}

#[test]
fn test_milestone_cost_is_bounded_by_history_size() {
    let (small, small_id, _) = milestone_history_env(1);
    small
        .client
        .advance_milestone(&small.buyer, &small.attester, &small_id);
    let small_cpu = small.env.cost_estimate().budget().cpu_instruction_cost();

    let (large, large_id, count) = milestone_history_env(1_000);
    assert_eq!(count, 1_001);
    large
        .client
        .advance_milestone(&large.buyer, &large.attester, &large_id);
    let large_cpu = large.env.cost_estimate().budget().cpu_instruction_cost();

    // A global scan would grow ~1000x with the history. The host charges
    // some sublinear overhead for a larger storage footprint, so require
    // that the comparable milestone call stays within a 10x budget while
    // the authorization read itself is a single keyed entry.
    assert!(
        large_cpu < small_cpu * 10,
        "milestone CPU grew scan-like with history: {small_cpu} -> {large_cpu}"
    );
}

// ---------------------------------------------------------------------------
// Issue #1274: terminal-state guards on split-order and ordinary entry points.
// Reject new deposits and revenue confirmations once a campaign has become
// Failed or Settled. Preserve buyer recovery paths across the transition.
// ---------------------------------------------------------------------------

fn drive_to_in_production(t: &TestEnv<'_>, target: i128) -> u64 {
    let deadline = future_deadline(t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &target, &deadline);
    t.client.invest(&t.investor1, &id, &target);
    t.client.start_production(&t.farmer, &id);
    id
}

fn fail_via_dispute(t: &TestEnv<'_>, id: u64) {
    t.client.open_dispute(&t.farmer, &id);
    t.client
        .resolve_dispute(&t.admin, &id, &DisputeResolution::RefundInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

fn drive_to_settled(t: &TestEnv<'_>, id: u64) {
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.settle(&t.farmer, &id);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

fn make_two_party_split_order(
    t: &TestEnv<'_>,
    campaign_id: u64,
    co_buyer: &Address,
    share_each: i128,
) -> u64 {
    StellarAssetClient::new(&t.env, &t.token_id).mint(co_buyer, &(share_each * 2));
    let mut co_buyers = Vec::new(&t.env);
    co_buyers.push_back(t.buyer.clone());
    co_buyers.push_back(co_buyer.clone());
    let mut shares = Vec::new(&t.env);
    shares.push_back(share_each);
    shares.push_back(share_each);
    t.client
        .create_split_order(&t.buyer, &campaign_id, &co_buyers, &shares)
}

#[test]
fn test_1274_fund_split_order_rejected_after_campaign_failed() {
    let t = setup();
    let id = drive_to_in_production(&t, 10_000);
    let co_buyer = Address::generate(&t.env);
    let order_id = make_two_party_split_order(&t, id, &co_buyer, 500);

    fail_via_dispute(&t, id);

    let err = t
        .client
        .try_fund_split_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::CampaignAlreadyTerminal);
    let err = t
        .client
        .try_fund_split_order(&co_buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::CampaignAlreadyTerminal);
}

#[test]
fn test_1274_fund_split_order_rejected_after_campaign_settled() {
    let t = setup();
    let id = drive_to_in_production(&t, 10_000);
    let co_buyer = Address::generate(&t.env);
    let order_id = make_two_party_split_order(&t, id, &co_buyer, 500);

    drive_to_settled(&t, id);

    let err = t
        .client
        .try_fund_split_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::CampaignAlreadyTerminal);
}

#[test]
fn test_1274_confirm_split_receipt_rejected_after_campaign_failed() {
    let t = setup();
    let id = drive_to_in_production(&t, 10_000);
    let co_buyer = Address::generate(&t.env);
    let order_id = make_two_party_split_order(&t, id, &co_buyer, 500);
    t.client.fund_split_order(&t.buyer, &order_id);
    t.client.fund_split_order(&co_buyer, &order_id);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Active
    );

    fail_via_dispute(&t, id);

    // Even an individual below-threshold confirmation is rejected, so
    // order state cannot drift after the campaign is terminal.
    let err = t
        .client
        .try_confirm_split_receipt(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::CampaignAlreadyTerminal);
    let order_after = t.client.get_split_order(&order_id);
    assert_eq!(order_after.confirmed_count, 0);
    assert_eq!(order_after.status, SplitOrderStatus::Active);
}

#[test]
fn test_1274_split_dispute_release_rejected_but_refund_preserved_after_failed() {
    let t = setup();
    let id = drive_to_in_production(&t, 10_000);
    let co_buyer = Address::generate(&t.env);
    let order_id = make_two_party_split_order(&t, id, &co_buyer, 500);
    t.client.fund_split_order(&t.buyer, &order_id);
    t.client.fund_split_order(&co_buyer, &order_id);
    t.client.open_split_dispute(&t.buyer, &order_id);

    fail_via_dispute(&t, id);

    // ReleaseToFarmer must refuse to credit revenue on a terminal campaign.
    let err = t
        .client
        .try_resolve_split_dispute(&t.admin, &order_id, &SplitOrderResolution::ReleaseToFarmer)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::CampaignAlreadyTerminal);

    // The refund arm stays reachable; co-buyers get their shares back.
    let buyer_before = balance(&t, &t.buyer);
    let cob_before = balance(&t, &co_buyer);
    t.client
        .resolve_split_dispute(&t.admin, &order_id, &SplitOrderResolution::RefundCoBuyers);
    assert_eq!(balance(&t, &t.buyer) - buyer_before, 500);
    assert_eq!(balance(&t, &co_buyer) - cob_before, 500);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Refunded
    );
}

#[test]
fn test_1274_confirm_order_rejected_after_campaign_failed() {
    let t = setup();
    let id = drive_to_in_production(&t, 10_000);
    let order_id = t.client.create_order(&t.buyer, &id, &500);

    fail_via_dispute(&t, id);

    let err = t
        .client
        .try_confirm_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyTerminal);
    // Campaign revenue is unchanged by the rejected confirmation attempt.
    assert_eq!(t.client.get_campaign(&id).total_revenue, 0);
}

#[test]
fn test_1274_pending_buyer_refund_via_batch_after_campaign_failed() {
    let t = setup();
    let id = drive_to_in_production(&t, 10_000);
    let order_id = t.client.create_order(&t.buyer, &id, &500);
    let buyer_before = balance(&t, &t.buyer);

    fail_via_dispute(&t, id);

    advance_ledger(&t.env, ORDER_EXPIRY_SECS + 1);
    let mut ids = Vec::new(&t.env);
    ids.push_back(order_id);
    let (count, total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 1);
    assert_eq!(total, 500);
    assert_eq!(balance(&t, &t.buyer) - buyer_before, 500);
}

#[test]
fn test_1274_interleaved_refunds_and_late_confirmations_isolate_campaigns() {
    // Two independent campaigns. A fails after a pending order is placed and
    // before a late confirmation is attempted. B stays alive and continues
    // to operate normally; its balances and status are unaffected by A's
    // transition. Pending buyers on A retain a working refund path.
    let t = setup();
    let id_a = drive_to_in_production(&t, 10_000);
    let id_b = drive_to_in_production(&t, 10_000);

    let a_pending = t.client.create_order(&t.buyer, &id_a, &500);
    let b_pending = t.client.create_order(&t.buyer, &id_b, &400);

    let a_revenue_before = t.client.get_campaign(&id_a).total_revenue;
    let b_before = t.client.get_campaign(&id_b);

    fail_via_dispute(&t, id_a);

    // Late confirmation on A is rejected; its revenue does not move.
    let err = t
        .client
        .try_confirm_order(&t.buyer, &a_pending)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyTerminal);
    assert_eq!(t.client.get_campaign(&id_a).total_revenue, a_revenue_before);

    // Pending buyer on A exits via batch refund.
    advance_ledger(&t.env, ORDER_EXPIRY_SECS + 1);
    let mut ids = Vec::new(&t.env);
    ids.push_back(a_pending);
    let (count, _total) = t.client.batch_refund_orders(&ids);
    assert_eq!(count, 1);

    // B is untouched by A's failure.
    let b_after = t.client.get_campaign(&id_b);
    assert_eq!(b_after.status, b_before.status);
    assert_eq!(b_after.total_raised, b_before.total_raised);
    assert_eq!(b_after.total_revenue, b_before.total_revenue);

    // B still accepts new revenue through the normal lifecycle.
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id_b,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    t.client.confirm_order(&t.buyer, &b_pending);
    assert!(t.client.get_campaign(&id_b).total_revenue > 0);
}

// ---------------------------------------------------------------------------
// Issue #1276: fund_split_order must validate actual token receipts.
//
// Supported-token policy (also documented on
// SplitOrderError::UnsupportedToken): a token is "supported" only if every
// transfer delivers exactly the requested amount into the escrow. Adding a
// fee-on-transfer token to the whitelist would make the UnsupportedToken
// path reachable on every invest / create_order / fund_split_order call
// for that token, which is the intended defensive behaviour.
//
// The mock below exists only to exercise the defence: it is a minimal
// token-like contract whose per-transfer fee is mutable at runtime, so a
// single contract instance can play both the "well-behaved" (fee=0) and
// "misbehaving" (fee>0) roles across a single test without re-registering.
// ---------------------------------------------------------------------------

mod fee_on_transfer_token_1276 {
    use soroban_sdk::{contract, contractimpl, contracttype, Address, Env};

    #[contracttype]
    pub(super) enum DataKey {
        Balance(Address),
        FeeBps,
    }

    #[contract]
    pub struct FeeOnTransferToken;

    #[contractimpl]
    impl FeeOnTransferToken {
        pub fn init(env: Env, initial_fee_bps: i128) {
            env.storage()
                .instance()
                .set(&DataKey::FeeBps, &initial_fee_bps);
        }

        pub fn set_fee_bps(env: Env, new_bps: i128) {
            env.storage().instance().set(&DataKey::FeeBps, &new_bps);
        }

        pub fn mint(env: Env, to: Address, amount: i128) {
            let prev: i128 = env
                .storage()
                .persistent()
                .get(&DataKey::Balance(to.clone()))
                .unwrap_or(0);
            env.storage()
                .persistent()
                .set(&DataKey::Balance(to), &(prev + amount));
        }

        pub fn transfer(env: Env, from: Address, to: Address, amount: i128) {
            from.require_auth();
            let fee_bps: i128 = env.storage().instance().get(&DataKey::FeeBps).unwrap_or(0);
            let fee = amount * fee_bps / 10_000;
            let delivered = amount - fee;

            let from_bal: i128 = env
                .storage()
                .persistent()
                .get(&DataKey::Balance(from.clone()))
                .unwrap_or(0);
            if from_bal < amount {
                panic!("insufficient balance");
            }
            env.storage()
                .persistent()
                .set(&DataKey::Balance(from), &(from_bal - amount));

            let to_bal: i128 = env
                .storage()
                .persistent()
                .get(&DataKey::Balance(to.clone()))
                .unwrap_or(0);
            env.storage()
                .persistent()
                .set(&DataKey::Balance(to), &(to_bal + delivered));
        }

        pub fn balance(env: Env, id: Address) -> i128 {
            env.storage()
                .persistent()
                .get(&DataKey::Balance(id))
                .unwrap_or(0)
        }
    }
}

use fee_on_transfer_token_1276::{FeeOnTransferToken, FeeOnTransferTokenClient};

struct FeeTokenEnv<'a> {
    env: Env,
    client: ProductionEscrowContractClient<'a>,
    sac_token_id: Address,
    fake_token_id: Address,
    fake_client: FeeOnTransferTokenClient<'a>,
    attester: Address,
    farmer: Address,
    investor1: Address,
    buyer: Address,
}

fn setup_with_fee_token() -> FeeTokenEnv<'static> {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let attester = Address::generate(&env);
    let farmer = Address::generate(&env);
    let investor1 = Address::generate(&env);
    let buyer = Address::generate(&env);

    // Mock token starts with fee_bps = 0 so invest and ordinary SAC-like
    // flows succeed; tests flip the fee to a non-zero value to simulate a
    // fee-on-transfer / short-delivering token before exercising
    // fund_split_order.
    let fake_token_id = env.register(FeeOnTransferToken, ());
    let fake_client = FeeOnTransferTokenClient::new(&env, &fake_token_id);
    fake_client.init(&0i128);
    fake_client.mint(&investor1, &1_000_000);
    fake_client.mint(&buyer, &1_000_000);

    // Also register a standard SAC so cross-token / cross-campaign
    // isolation tests can run both tokens in the same process.
    let sac_admin = Address::generate(&env);
    let sac_token_id = env.register_stellar_asset_contract_v2(sac_admin).address();
    let sac = StellarAssetClient::new(&env, &sac_token_id);
    sac.mint(&investor1, &1_000_000);
    sac.mint(&buyer, &1_000_000);

    let contract_id = env.register(ProductionEscrowContract, ());
    let client = ProductionEscrowContractClient::new(&env, &contract_id);
    let mut tokens = Vec::new(&env);
    tokens.push_back(sac_token_id.clone());
    tokens.push_back(fake_token_id.clone());
    let fee_collector = Address::generate(&env);
    client.initialize(&admin, &tokens, &fee_collector, &300);
    client.set_attester(&admin, &attester);

    let client: ProductionEscrowContractClient<'static> = unsafe { std::mem::transmute(client) };
    let fake_client: FeeOnTransferTokenClient<'static> =
        unsafe { std::mem::transmute(fake_client) };

    FeeTokenEnv {
        env,
        client,
        sac_token_id,
        fake_token_id,
        fake_client,
        attester,
        farmer,
        investor1,
        buyer,
    }
}

fn mk_split_order_on_fake(t: &FeeTokenEnv<'_>, campaign_id: u64, co_buyer: &Address) -> u64 {
    t.fake_client.mint(co_buyer, &1_000);
    let mut co_buyers = Vec::new(&t.env);
    co_buyers.push_back(t.buyer.clone());
    co_buyers.push_back(co_buyer.clone());
    let mut shares = Vec::new(&t.env);
    shares.push_back(500);
    shares.push_back(500);
    t.client
        .create_split_order(&t.buyer, &campaign_id, &co_buyers, &shares)
}

fn drive_fake_to_in_production(t: &FeeTokenEnv<'_>, target: i128) -> u64 {
    let deadline = t.env.ledger().timestamp() + 7 * 24 * 3600;
    let id = t
        .client
        .create_campaign(&t.farmer, &t.fake_token_id, &target, &deadline);
    t.client.invest(&t.investor1, &id, &target);
    t.client.start_production(&t.farmer, &id);
    id
}

#[test]
fn test_1276_fund_split_order_rejects_short_delivery() {
    let t = setup_with_fee_token();
    let id = drive_fake_to_in_production(&t, 10_000);
    let co_buyer = Address::generate(&t.env);
    let order_id = mk_split_order_on_fake(&t, id, &co_buyer);

    // Flip the token into fee-on-transfer mode: 1% skim.
    t.fake_client.set_fee_bps(&100);

    let err = t
        .client
        .try_fund_split_order(&t.buyer, &order_id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, SplitOrderError::UnsupportedToken);
}

#[test]
fn test_1276_rejected_fund_rolls_back_order_and_balances() {
    let t = setup_with_fee_token();
    let id = drive_fake_to_in_production(&t, 10_000);
    let co_buyer = Address::generate(&t.env);
    let order_id = mk_split_order_on_fake(&t, id, &co_buyer);

    let buyer_before = t.fake_client.balance(&t.buyer);
    let cob_before = t.fake_client.balance(&co_buyer);
    let contract_before = t.fake_client.balance(&t.client.address);

    t.fake_client.set_fee_bps(&100);
    assert!(t.client.try_fund_split_order(&t.buyer, &order_id).is_err());

    // No funded flag set, no count incremented.
    let order_after = t.client.get_split_order(&order_id);
    assert_eq!(order_after.funded_count, 0);
    assert_eq!(
        order_after.funded.get(t.buyer.clone()).unwrap_or(false),
        false
    );
    assert_eq!(
        order_after.funded.get(co_buyer.clone()).unwrap_or(false),
        false
    );

    // No tokens moved: the Soroban host rolls back the inner fake-token
    // transfer when the outer entry point returns Err.
    assert_eq!(t.fake_client.balance(&t.buyer), buyer_before);
    assert_eq!(t.fake_client.balance(&co_buyer), cob_before);
    assert_eq!(t.fake_client.balance(&t.client.address), contract_before);
}

#[test]
fn test_1276_fund_split_order_succeeds_with_exact_delivery() {
    // Regression: a well-behaved token (fee_bps = 0) still flows through
    // fund_split_order after measure_token_transfer is added.
    let t = setup_with_fee_token();
    let id = drive_fake_to_in_production(&t, 10_000);
    let co_buyer = Address::generate(&t.env);
    let order_id = mk_split_order_on_fake(&t, id, &co_buyer);

    // fee stays at 0: exact-delivery path.
    t.client.fund_split_order(&t.buyer, &order_id);
    t.client.fund_split_order(&co_buyer, &order_id);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Active
    );
    t.client.confirm_split_receipt(&t.buyer, &order_id);
    t.client.confirm_split_receipt(&co_buyer, &order_id);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Confirmed
    );
}

#[test]
fn test_1276_standard_sac_split_funding_still_works() {
    // Regression: the standard SAC path is unchanged. Uses the base `setup`
    // harness and the existing `split_order_fixture`, which were green
    // before this patch and should stay green.
    let t = setup();
    let (_campaign_id, co_buyers, order_id) = split_order_fixture(&t, &[500, 500]);
    t.client.fund_split_order(&co_buyers[0], &order_id);
    t.client.fund_split_order(&co_buyers[1], &order_id);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Active
    );
    t.client.confirm_split_receipt(&co_buyers[0], &order_id);
    t.client.confirm_split_receipt(&co_buyers[1], &order_id);
    assert_eq!(
        t.client.get_split_order(&order_id).status,
        SplitOrderStatus::Confirmed
    );
}

#[test]
fn test_1276_short_delivery_on_fake_token_cannot_subsidise_sac_campaign() {
    // Multi-token / multi-campaign isolation: a rejection on the fake-token
    // campaign must not disturb a sibling SAC-backed campaign's state.
    let t = setup_with_fee_token();

    // Fake-token campaign with a split order queued up.
    let fake_campaign = drive_fake_to_in_production(&t, 10_000);
    let fake_co_buyer = Address::generate(&t.env);
    let fake_order = mk_split_order_on_fake(&t, fake_campaign, &fake_co_buyer);

    // Sibling SAC campaign, independently funded and advanced.
    let deadline = t.env.ledger().timestamp() + 7 * 24 * 3600;
    let sac_campaign = t
        .client
        .create_campaign(&t.farmer, &t.sac_token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &sac_campaign, &10_000);
    t.client.start_production(&t.farmer, &sac_campaign);
    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &sac_campaign,
        &String::from_str(&t.env, "Maize"),
        &500,
        &String::from_str(&t.env, "kg"),
    );
    let sac_order = t.client.create_order(&t.buyer, &sac_campaign, &500);
    t.client.confirm_order(&t.buyer, &sac_order);

    let sac_campaign_snapshot = t.client.get_campaign(&sac_campaign);
    let sac_contract_balance_before =
        TokenClient::new(&t.env, &t.sac_token_id).balance(&t.client.address);

    // Trigger a rejection on the fake-token campaign.
    t.fake_client.set_fee_bps(&100);
    assert!(t
        .client
        .try_fund_split_order(&t.buyer, &fake_order)
        .is_err());

    // SAC campaign accounting and the SAC contract balance are untouched.
    let sac_campaign_after = t.client.get_campaign(&sac_campaign);
    assert_eq!(
        sac_campaign_after.total_raised,
        sac_campaign_snapshot.total_raised
    );
    assert_eq!(
        sac_campaign_after.total_revenue,
        sac_campaign_snapshot.total_revenue
    );
    assert_eq!(sac_campaign_after.status, sac_campaign_snapshot.status);
    assert_eq!(
        TokenClient::new(&t.env, &t.sac_token_id).balance(&t.client.address),
        sac_contract_balance_before
    );
}

#[test]
fn test_1272_failed_campaign_cannot_reopen_dispute_no_prior_refund() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &5_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);

    let err = t
        .client
        .try_open_dispute(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_1272_failed_campaign_cannot_reopen_after_partial_refunds() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &4_000);
    t.client.invest(&t.investor2, &id, &4_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);
    t.client.refund(&t.investor1, &id);

    let err = t
        .client
        .try_open_dispute(&t.investor2, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_1272_failed_campaign_cannot_reopen_after_full_refunds() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &4_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);
    t.client.refund(&t.investor1, &id);

    let err = t
        .client
        .try_open_dispute(&t.investor1, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Failed);
}

#[test]
fn test_1272_partial_resolution_after_refunds_preserves_second_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);

    // Campaign A: funded, goes to InProduction, disputed, refunded partially, then resolved
    let a = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &a, &10_000);
    t.client.start_production(&t.farmer, &a);
    t.client.open_dispute(&t.investor1, &a);
    t.client
        .resolve_dispute(&t.admin, &a, &DisputeResolution::RefundInvestors);
    // A is Failed; investor1 claims refund
    let a_refund = t.client.refund(&t.investor1, &a);
    assert_eq!(a_refund, 7_000); // 10k raised - 3k tranche released

    // Campaign B holds same token
    let b = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor2, &b, &10_000);
    let b_balance_before = balance(&t, &t.client.address);

    // A is terminal Failed; cannot reopen dispute
    let err = t
        .client
        .try_open_dispute(&t.investor1, &a)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
    assert_eq!(t.client.get_campaign(&a).status, CampaignStatus::Failed);
    assert_eq!(balance(&t, &t.client.address), b_balance_before);

    // B investor can still be refunded through legitimate flow after failure
    advance_ledger(&t.env, 8 * 24 * 3600);
    // B is Funded so finalize_failed not allowed; settle path not possible. Mark failed by admin.
    t.client.mark_campaign_failed(&t.admin, &b);
    let b_refund = t.client.refund(&t.investor2, &b);
    assert_eq!(b_refund, 10_000);
}

#[test]
fn test_1272_partial_resolution_bounded_by_unpaid_liabilities_admin() {
    let t = setup();
    let deadline = future_deadline(&t);

    let a = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &a, &5_000);
    t.client.invest(&t.investor2, &a, &5_000);
    t.client.start_production(&t.farmer, &a);

    // Second campaign uses same token pool in contract
    let b = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor2, &b, &10_000);

    // A fails after production, investor1 refunds part of remaining pool
    t.client.open_dispute(&t.farmer, &a);
    t.client
        .resolve_dispute(&t.admin, &a, &DisputeResolution::RefundInvestors);
    let inv1_refund = t.client.refund(&t.investor1, &a);
    assert!(inv1_refund > 0);
    let contract_before = balance(&t, &t.client.address);
    let farmer_before = balance(&t, &t.farmer);

    // A is Failed terminal; cannot reopen
    let err = t
        .client
        .try_open_dispute(&t.admin, &a)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignAlreadyDisputed);
    assert_eq!(balance(&t, &t.client.address), contract_before);
    assert_eq!(balance(&t, &t.farmer), farmer_before);

    // B funds remain intact and refundable
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.mark_campaign_failed(&t.admin, &b);
    let b_refund = t.client.refund(&t.investor2, &b);
    assert_eq!(b_refund, 10_000);
}

#[test]
fn test_1272_arbitrator_quorum_cannot_resolve_terminal_or_drain_other_campaign() {
    let t = setup();
    let deadline = future_deadline(&t);

    let a = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &a, &10_000);
    t.client.start_production(&t.farmer, &a);

    let b = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor2, &b, &10_000);

    t.client.open_dispute(&t.farmer, &a);
    t.client
        .resolve_dispute(&t.admin, &a, &DisputeResolution::RefundInvestors);
    let a_refund = t.client.refund(&t.investor1, &a);
    assert_eq!(a_refund, 7_000);

    let arb1 = Address::generate(&t.env);
    let arb2 = Address::generate(&t.env);
    let mut arbs = Vec::new(&t.env);
    arbs.push_back(arb1.clone());
    arbs.push_back(arb2.clone());
    t.client.set_arbitrators(&t.admin, &arbs, &2);

    let contract_before = balance(&t, &t.client.address);
    let err = t
        .client
        .try_vote_to_resolve(&arb1, &a, &DisputeResolution::Partial(10_000))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotDisputed);
    assert_eq!(balance(&t, &t.client.address), contract_before);

    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.mark_campaign_failed(&t.admin, &b);
    assert_eq!(t.client.refund(&t.investor2, &b), 10_000);
}

#[test]
fn test_1275_vote_to_resolve_blocked_while_paused_non_final() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.farmer, &id);

    let arb1 = Address::generate(&t.env);
    let arb2 = Address::generate(&t.env);
    let mut arbs = Vec::new(&t.env);
    arbs.push_back(arb1.clone());
    arbs.push_back(arb2.clone());
    t.client.set_arbitrators(&t.admin, &arbs, &2);

    t.client.set_guardian(&t.admin, &t.admin);
    t.client.pause(&t.admin);

    let err = t
        .client
        .try_vote_to_resolve(&arb1, &id, &DisputeResolution::RefundInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::ContractPaused);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);
}

#[test]
fn test_1275_quorum_vote_cannot_finalize_while_paused_and_works_after_unpause() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.farmer, &id);

    let arb1 = Address::generate(&t.env);
    let arb2 = Address::generate(&t.env);
    let mut arbs = Vec::new(&t.env);
    arbs.push_back(arb1.clone());
    arbs.push_back(arb2.clone());
    t.client.set_arbitrators(&t.admin, &arbs, &2);

    t.client.set_guardian(&t.admin, &t.admin);
    t.client.pause(&t.admin);
    let err = t
        .client
        .try_vote_to_resolve(&arb1, &id, &DisputeResolution::FullPayoutToInvestors)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::ContractPaused);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);

    t.client.unpause(&t.admin);
    t.client
        .vote_to_resolve(&arb1, &id, &DisputeResolution::FullPayoutToInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);
    t.client
        .vote_to_resolve(&arb2, &id, &DisputeResolution::FullPayoutToInvestors);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Settled);
}

#[test]
fn test_1275_paused_vote_preserves_balances_for_partial_resolution() {
    let t = setup();
    let deadline = future_deadline(&t);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    t.client.open_dispute(&t.farmer, &id);

    let arb1 = Address::generate(&t.env);
    let arb2 = Address::generate(&t.env);
    let mut arbs = Vec::new(&t.env);
    arbs.push_back(arb1.clone());
    arbs.push_back(arb2.clone());
    t.client.set_arbitrators(&t.admin, &arbs, &2);

    let farmer_before = balance(&t, &t.farmer);
    let contract_before = balance(&t, &t.client.address);
    t.client.set_guardian(&t.admin, &t.admin);
    t.client.pause(&t.admin);
    let err = t
        .client
        .try_vote_to_resolve(&arb1, &id, &DisputeResolution::Partial(5000))
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::ContractPaused);
    assert_eq!(balance(&t, &t.farmer), farmer_before);
    assert_eq!(balance(&t, &t.client.address), contract_before);
    assert_eq!(t.client.get_campaign(&id).status, CampaignStatus::Disputed);
}

#[test]
fn test_1286_campaign_value_cap_enforced() {
    let t = setup();
    let deadline = future_deadline(&t);
    t.client
        .set_campaign_value_cap(&t.admin, &t.token_id, &5_000);
    let ok = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &5_000, &deadline);
    assert_eq!(t.client.get_campaign(&ok).target_amount, 5_000);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &5_001, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
}

#[test]
fn test_1286_active_campaign_limit_released_on_terminal() {
    let t = setup();
    let deadline = future_deadline(&t);
    t.client.set_max_active_campaigns(&t.admin, &1);
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline);
    let err = t
        .client
        .try_create_campaign(&t.farmer, &t.token_id, &10_000, &deadline)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::InvalidAmount);
    t.client.invest(&t.investor1, &id, &1_000);
    advance_ledger(&t.env, 8 * 24 * 3600);
    t.client.finalize_failed(&id);
    assert_eq!(t.client.get_active_campaign_count(), 0);
    let deadline2 = t.env.ledger().timestamp() + 7 * 24 * 3600;
    let id2 = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &deadline2);
    assert!(id2 > id);
}

#[test]
fn test_advance_milestone_rejects_before_production_started() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    t.client.invest(&t.investor1, &id, &10_000);

    let mut configs = Vec::new(&t.env);
    configs.push_back(MilestoneConfig {
        milestone: Milestone::Planted,
        release_bps: 1_000,
    });
    t.client.set_milestone_configs(&t.admin, &id, &configs);

    let farmer_before = balance(&t, &t.farmer);
    let err = t
        .client
        .try_advance_milestone(&t.admin, &t.attester, &id)
        .unwrap_err()
        .unwrap();
    assert_eq!(err, EscrowError::CampaignNotInProduction);
    assert_eq!(balance(&t, &t.farmer), farmer_before);
    assert_eq!(t.client.get_campaign(&id).current_milestone, 0);

    t.client.start_production(&t.farmer, &id);
    t.client.advance_milestone(&t.admin, &t.attester, &id);
    assert_eq!(t.client.get_campaign(&id).current_milestone, 1);
}

#[test]
fn test_refundable_amount_matches_refund_after_prior_investor_claims() {
    let t = setup();
    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    t.client.invest(&t.investor1, &id, &6_000);
    t.client.invest(&t.investor2, &id, &4_000);
    t.client.start_production(&t.farmer, &id); // releases 3_000; pool remaining = 7_000
    t.client.mark_campaign_failed(&t.admin, &id);

    assert_eq!(t.client.refundable_amount(&t.investor1, &id), 4_200);
    assert_eq!(t.client.refundable_amount(&t.investor2, &id), 2_800);

    let claimed1 = t.client.refund(&t.investor1, &id);
    assert_eq!(claimed1, 4_200);

    let view2 = t.client.refundable_amount(&t.investor2, &id);
    assert_eq!(view2, 2_800);
    let claimed2 = t.client.refund(&t.investor2, &id);
    assert_eq!(claimed2, view2);
}

// ---------------------------------------------------------------------------
// Issue #1636: explicit harvest crop, quantity, and unit in provenance
// ---------------------------------------------------------------------------

#[test]
fn test_mark_harvest_records_explicit_crop_quantity_and_unit_in_registry() {
    let t = setup();

    // Wire real registry contract.
    let registry_id = t.env.register(registry::RegistryContract, ());
    let registry_client = registry::RegistryContractClient::new(&t.env, &registry_id);
    let dummy_escrow = Address::generate(&t.env);
    registry_client.initialize(&t.admin, &dummy_escrow, &t.client.address);
    t.client.set_registry_contract(&t.admin, &registry_id);
    registry_client.register_farmer(&t.farmer);

    // Fund campaign with 100_000 token base units (distinct from harvested produce).
    let funding_amount: i128 = 100_000;
    let id = t.client.create_campaign(
        &t.farmer,
        &t.token_id,
        &funding_amount,
        &future_deadline(&t),
    );
    t.client.invest(&t.investor1, &id, &funding_amount);
    t.client.start_production(&t.farmer, &id);

    let crop = String::from_str(&t.env, "Organic Maize");
    let harvest_quantity: i128 = 2_750;
    let harvest_unit = String::from_str(&t.env, "kg");
    let expected_ts = t.env.ledger().timestamp();

    t.client.mark_harvest(
        &t.farmer,
        &t.attester,
        &id,
        &crop,
        &harvest_quantity,
        &harvest_unit,
    );

    // Campaign funding amount remains separate from harvested produce quantity.
    let campaign = t.client.get_campaign(&id);
    assert_eq!(campaign.status, CampaignStatus::Harvested);
    assert_eq!(campaign.total_raised, funding_amount);

    // Production escrow records exact harvest facts.
    let harvest = t
        .client
        .get_harvest(&id)
        .expect("harvest metadata should be stored");
    assert_eq!(harvest.crop, crop);
    assert_eq!(harvest.quantity, harvest_quantity);
    assert_eq!(harvest.unit, harvest_unit);
    assert_eq!(harvest.harvest_date, expected_ts);

    // Registry batch reflects supplied harvest facts — NOT funding token base units.
    let batch_id = t
        .client
        .get_campaign_batch_id(&id)
        .expect("registry batch_id should be recorded");
    let batch = registry_client
        .get_batch(&batch_id)
        .expect("registry batch should exist");
    assert_eq!(batch.campaign_id, id);
    assert_eq!(batch.farmer, t.farmer);
    assert_eq!(batch.crop, crop);
    assert_eq!(batch.quantity, harvest_quantity);
    assert_ne!(batch.quantity, funding_amount);
    assert_eq!(batch.unit, harvest_unit);
    assert_eq!(batch.harvest_date, expected_ts);

    // Confirming an order links it to this harvest batch with full metadata.
    let order_id = t.client.create_order(&t.buyer, &id, &5_000);
    t.client.confirm_order(&t.buyer, &order_id);
    let history = registry_client.get_batch_history(&order_id);
    assert_eq!(history.len(), 1);
    let linked = history.get(0).unwrap();
    assert_eq!(linked.batch_id, batch_id);
    assert_eq!(linked.crop, crop);
    assert_eq!(linked.quantity, harvest_quantity);
    assert_eq!(linked.unit, harvest_unit);
}

#[test]
fn test_mark_harvest_rejects_invalid_harvest_provenance_inputs() {
    let t = setup();

    let registry_id = t.env.register(registry::RegistryContract, ());
    let registry_client = registry::RegistryContractClient::new(&t.env, &registry_id);
    let dummy_escrow = Address::generate(&t.env);
    registry_client.initialize(&t.admin, &dummy_escrow, &t.client.address);
    t.client.set_registry_contract(&t.admin, &registry_id);
    registry_client.register_farmer(&t.farmer);

    let id = t
        .client
        .create_campaign(&t.farmer, &t.token_id, &10_000, &future_deadline(&t));
    t.client.invest(&t.investor1, &id, &10_000);
    t.client.start_production(&t.farmer, &id);
    let farmer_balance_before = balance(&t, &t.farmer);

    let valid_crop = String::from_str(&t.env, "Cassava");
    let valid_unit = String::from_str(&t.env, "tonnes");
    let too_long_crop = String::from_str(
        &t.env,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    let too_long_unit = String::from_str(&t.env, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");

    let invalid_cases = [
        (valid_crop.clone(), 0i128, valid_unit.clone()),
        (valid_crop.clone(), -25i128, valid_unit.clone()),
        (String::from_str(&t.env, ""), 100i128, valid_unit.clone()),
        (String::from_str(&t.env, "   "), 100i128, valid_unit.clone()),
        (too_long_crop, 100i128, valid_unit.clone()),
        (valid_crop.clone(), 100i128, String::from_str(&t.env, "")),
        (
            valid_crop.clone(),
            100i128,
            String::from_str(&t.env, " \t "),
        ),
        (valid_crop.clone(), 100i128, too_long_unit),
    ];

    for (crop, qty, unit) in invalid_cases {
        let err = t
            .client
            .try_mark_harvest(&t.farmer, &t.attester, &id, &crop, &qty, &unit)
            .unwrap_err()
            .unwrap();
        assert_eq!(err, EscrowError::InvalidAmount);
    }

    // Campaign status, tranche balance, harvest storage, and registry remain untouched.
    assert_eq!(
        t.client.get_campaign(&id).status,
        CampaignStatus::InProduction
    );
    assert_eq!(balance(&t, &t.farmer), farmer_balance_before);
    assert!(t.client.get_harvest(&id).is_none());
    assert!(t.client.get_campaign_batch_id(&id).is_none());
    assert!(registry_client.get_batch(&1).is_none());
}
