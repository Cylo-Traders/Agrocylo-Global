//! Issue #1637: registry failures during `mark_harvest` / `confirm_order` must
//! leave a durable marker and be recoverable, without touching campaign or
//! order state. Runs against the real registry contract.

extern crate std;

use registry::{RegistryContract, RegistryContractClient, RegistryError};
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    token::{Client as TokenClient, StellarAssetClient},
    Address, Env, String, Vec,
};

use crate::{
    registry_client, CampaignStatus, OrderStatus, ProductionEscrowContract,
    ProductionEscrowContractClient, ProvenanceError, ProvenanceStatus,
};

const REGISTRY_PAUSED: u32 = RegistryError::ContractPaused as u32;

struct Setup {
    env: Env,
    escrow: ProductionEscrowContractClient<'static>,
    registry: RegistryContractClient<'static>,
    token: Address,
    admin: Address,
    attester: Address,
    guardian: Address,
    farmer: Address,
    investor: Address,
    buyer: Address,
}

/// Escrow and registry deployed and initialized, but not wired together yet.
fn setup_unwired() -> Setup {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let attester = Address::generate(&env);
    let guardian = Address::generate(&env);
    let farmer = Address::generate(&env);
    let investor = Address::generate(&env);
    let buyer = Address::generate(&env);

    let token = env
        .register_stellar_asset_contract_v2(Address::generate(&env))
        .address();
    let sac = StellarAssetClient::new(&env, &token);
    sac.mint(&investor, &1_000_000);
    sac.mint(&buyer, &1_000_000);

    let escrow =
        ProductionEscrowContractClient::new(&env, &env.register(ProductionEscrowContract, ()));
    escrow.initialize(
        &admin,
        &Vec::from_array(&env, [token.clone()]),
        &Address::generate(&env),
        &300,
    );
    escrow.set_attester(&admin, &attester);
    escrow.set_guardian(&admin, &guardian);

    let registry = RegistryContractClient::new(&env, &env.register(RegistryContract, ()));
    registry.initialize(&admin, &Address::generate(&env), &escrow.address);
    registry.set_guardian(&admin, &guardian);
    registry.register_farmer(&farmer);

    Setup {
        env,
        escrow,
        registry,
        token,
        admin,
        attester,
        guardian,
        farmer,
        investor,
        buyer,
    }
}

fn setup() -> Setup {
    let s = setup_unwired();
    s.wire_registry();
    s
}

impl Setup {
    fn wire_registry(&self) {
        self.escrow
            .set_registry_contract(&self.admin, &self.registry.address);
    }

    fn campaign_in_production(&self) -> u64 {
        let deadline = self.env.ledger().timestamp() + 1_000;
        let id = self
            .escrow
            .create_campaign(&self.farmer, &self.token, &100_000, &deadline);
        self.escrow.invest(&self.investor, &id, &100_000);
        self.escrow.start_production(&self.farmer, &id);
        id
    }

    fn mark_harvest(&self, campaign_id: u64) {
        self.escrow.mark_harvest(
            &self.farmer,
            &self.attester,
            &campaign_id,
            &String::from_str(&self.env, "Maize"),
            &2_750,
            &String::from_str(&self.env, "kg"),
        );
    }

    fn confirmed_order(&self, campaign_id: u64) -> u64 {
        let id = self.escrow.create_order(&self.buyer, &campaign_id, &1_000);
        self.escrow.confirm_order(&self.buyer, &id);
        id
    }

    fn balance(&self, who: &Address) -> i128 {
        TokenClient::new(&self.env, &self.token).balance(who)
    }
}

#[test]
fn test_mirrored_registry_error_codes_match_registry() {
    for (mirrored, actual) in [
        (
            registry_client::FARMER_NOT_REGISTERED,
            RegistryError::FarmerNotRegistered,
        ),
        (
            registry_client::UNAUTHORIZED_CONTRACT,
            RegistryError::UnauthorizedContract,
        ),
        (
            registry_client::INVALID_FARMER_ADDRESS,
            RegistryError::InvalidFarmerAddress,
        ),
        (
            registry_client::BATCH_NOT_FOUND,
            RegistryError::BatchNotFound,
        ),
        (
            registry_client::ORDER_BATCH_LINK_EXISTS,
            RegistryError::OrderBatchLinkExists,
        ),
        (
            registry_client::INVALID_BATCH_INPUT,
            RegistryError::InvalidBatchInput,
        ),
        (
            registry_client::PROVENANCE_LINK_LIMIT_REACHED,
            RegistryError::ProvenanceLinkLimitReached,
        ),
    ] {
        assert_eq!(mirrored, actual as u32);
    }
}

#[test]
fn test_no_pending_record_when_registry_calls_succeed() {
    let s = setup();
    let campaign_id = s.campaign_in_production();
    s.mark_harvest(campaign_id);
    let order_id = s.confirmed_order(campaign_id);

    assert!(s
        .escrow
        .get_campaign_provenance_pending(&campaign_id)
        .is_none());
    assert!(s.escrow.get_order_provenance_pending(&order_id).is_none());
}

#[test]
fn test_transient_mint_failure_is_recorded_then_retried_once() {
    let s = setup();
    let campaign_id = s.campaign_in_production();

    s.registry.pause(&s.guardian);
    s.mark_harvest(campaign_id);

    // The harvest itself went through, and the gap is visible on-chain.
    let campaign = s.escrow.get_campaign(&campaign_id);
    let harvest = s.escrow.get_harvest(&campaign_id).unwrap();
    let farmer_balance = s.balance(&s.farmer);
    assert_eq!(campaign.status, CampaignStatus::Harvested);
    assert_eq!(farmer_balance, 70_000);
    assert_eq!(s.escrow.get_campaign_batch_id(&campaign_id), None);
    let pending = s
        .escrow
        .get_campaign_provenance_pending(&campaign_id)
        .unwrap();
    assert_eq!(pending.status, ProvenanceStatus::Retryable(REGISTRY_PAUSED));
    assert_eq!(pending.attempts, 1);

    // Retrying while the registry is still down only refreshes the marker.
    s.env.ledger().with_mut(|l| l.timestamp += 500);
    assert_eq!(
        s.escrow.sync_campaign_provenance(&campaign_id),
        ProvenanceStatus::Retryable(REGISTRY_PAUSED)
    );
    let pending = s
        .escrow
        .get_campaign_provenance_pending(&campaign_id)
        .unwrap();
    assert_eq!(pending.attempts, 2);
    assert_eq!(pending.last_attempt_at, s.env.ledger().timestamp());

    // Repeated successful retries mint exactly one batch.
    s.registry.unpause(&s.admin);
    for _ in 0..3 {
        assert_eq!(
            s.escrow.sync_campaign_provenance(&campaign_id),
            ProvenanceStatus::Synced
        );
    }
    assert!(s
        .escrow
        .get_campaign_provenance_pending(&campaign_id)
        .is_none());
    let batch_id = s.escrow.get_campaign_batch_id(&campaign_id).unwrap();
    let batch = s.registry.get_batch(&batch_id).unwrap();
    assert!(s.registry.get_batch(&(batch_id + 1)).is_none());

    // The batch carries the attested facts, not values from retry time.
    assert_eq!(batch.farmer, s.farmer);
    assert_eq!(batch.crop, harvest.crop);
    assert_eq!(batch.quantity, harvest.quantity);
    assert_eq!(batch.unit, harvest.unit);
    assert_eq!(batch.harvest_date, harvest.harvest_date);
    assert_ne!(batch.harvest_date, s.env.ledger().timestamp());

    // Primary state is untouched: no second transition, no second tranche.
    assert_eq!(s.escrow.get_campaign(&campaign_id), campaign);
    assert_eq!(s.balance(&s.farmer), farmer_balance);
}

#[test]
fn test_transient_link_failure_is_recorded_then_retried_once() {
    let s = setup();
    let campaign_id = s.campaign_in_production();
    s.mark_harvest(campaign_id);
    let batch_id = s.escrow.get_campaign_batch_id(&campaign_id).unwrap();

    s.registry.pause(&s.guardian);
    let order_id = s.confirmed_order(campaign_id);

    let order = s.escrow.get_order(&order_id);
    let campaign = s.escrow.get_campaign(&campaign_id);
    let escrow_balance = s.balance(&s.escrow.address);
    assert_eq!(order.status, OrderStatus::Confirmed);
    assert_eq!(campaign.total_revenue, 970);
    let pending = s.escrow.get_order_provenance_pending(&order_id).unwrap();
    assert_eq!(pending.status, ProvenanceStatus::Retryable(REGISTRY_PAUSED));
    assert_eq!(pending.attempts, 1);

    s.registry.unpause(&s.admin);
    for _ in 0..3 {
        assert_eq!(
            s.escrow.sync_order_provenance(&order_id),
            ProvenanceStatus::Synced
        );
    }
    assert!(s.escrow.get_order_provenance_pending(&order_id).is_none());
    assert_eq!(s.registry.get_batch_history(&order_id).len(), 1);
    assert_eq!(
        s.registry.get_batch(&batch_id).unwrap().linked_order_count,
        1
    );

    // Revenue was credited once, by the confirmation.
    assert_eq!(s.escrow.get_order(&order_id), order);
    assert_eq!(s.escrow.get_campaign(&campaign_id), campaign);
    assert_eq!(s.balance(&s.escrow.address), escrow_balance);
}

#[test]
fn test_order_waits_for_batch_after_failed_mint() {
    let s = setup();
    let campaign_id = s.campaign_in_production();
    s.registry.pause(&s.guardian);
    s.mark_harvest(campaign_id);
    s.registry.unpause(&s.admin);

    // The registry is healthy again, but there is no batch to link to yet.
    let order_id = s.confirmed_order(campaign_id);
    assert_eq!(
        s.escrow
            .get_order_provenance_pending(&order_id)
            .unwrap()
            .status,
        ProvenanceStatus::AwaitingBatch
    );
    assert_eq!(
        s.escrow.sync_order_provenance(&order_id),
        ProvenanceStatus::AwaitingBatch
    );

    s.escrow.sync_campaign_provenance(&campaign_id);
    assert_eq!(
        s.escrow.sync_order_provenance(&order_id),
        ProvenanceStatus::Synced
    );
    assert_eq!(s.registry.get_batch_history(&order_id).len(), 1);
}

#[test]
fn test_pre_harvest_order_can_be_linked_after_harvest() {
    let s = setup();
    let campaign_id = s.campaign_in_production();
    let order_id = s.confirmed_order(campaign_id);
    assert_eq!(
        s.escrow
            .get_order_provenance_pending(&order_id)
            .unwrap()
            .status,
        ProvenanceStatus::AwaitingBatch
    );

    s.mark_harvest(campaign_id);
    assert_eq!(
        s.escrow.sync_order_provenance(&order_id),
        ProvenanceStatus::Synced
    );
    assert_eq!(s.registry.get_batch_history(&order_id).len(), 1);
}

#[test]
fn test_link_limit_is_reported_as_permanent() {
    let s = setup();
    let campaign_id = s.campaign_in_production();
    s.mark_harvest(campaign_id);
    let batch_id = s.escrow.get_campaign_batch_id(&campaign_id).unwrap();

    // 50 = the registry's MAX_PROVENANCE_LINKS.
    for _ in 0..50 {
        let id = s.confirmed_order(campaign_id);
        assert!(s.escrow.get_order_provenance_pending(&id).is_none());
    }
    let order_id = s.confirmed_order(campaign_id);

    let expected = ProvenanceStatus::Failed(RegistryError::ProvenanceLinkLimitReached as u32);
    assert_eq!(s.escrow.sync_order_provenance(&order_id), expected);
    let pending = s.escrow.get_order_provenance_pending(&order_id).unwrap();
    assert_eq!(pending.status, expected);
    assert_eq!(pending.attempts, 2);
    assert_eq!(s.escrow.get_order(&order_id).status, OrderStatus::Confirmed);
    assert_eq!(
        s.registry.get_batch(&batch_id).unwrap().linked_order_count,
        50
    );
}

#[test]
fn test_campaign_unknown_to_registry_is_reported_as_permanent() {
    // Created before the registry was wired, so the registry never heard of it.
    let s = setup_unwired();
    let campaign_id = s.campaign_in_production();
    s.wire_registry();
    s.mark_harvest(campaign_id);

    assert_eq!(
        s.escrow
            .get_campaign_provenance_pending(&campaign_id)
            .unwrap()
            .status,
        ProvenanceStatus::Failed(RegistryError::FarmerNotRegistered as u32)
    );
}

#[test]
fn test_registry_failure_without_error_code_is_retryable() {
    let s = setup();
    let campaign_id = s.campaign_in_production();
    // Nothing is deployed at this address.
    s.escrow
        .set_registry_contract(&s.admin, &Address::generate(&s.env));
    s.mark_harvest(campaign_id);
    assert_eq!(
        s.escrow
            .get_campaign_provenance_pending(&campaign_id)
            .unwrap()
            .status,
        ProvenanceStatus::Retryable(0)
    );

    s.wire_registry();
    assert_eq!(
        s.escrow.sync_campaign_provenance(&campaign_id),
        ProvenanceStatus::Synced
    );
}

#[test]
fn test_sync_rejects_requests_it_cannot_attempt() {
    let s = setup_unwired();
    let campaign_id = s.campaign_in_production();
    assert_eq!(
        s.escrow.try_sync_campaign_provenance(&campaign_id),
        Err(Ok(ProvenanceError::RegistryNotConfigured))
    );
    assert_eq!(
        s.escrow.try_sync_order_provenance(&1),
        Err(Ok(ProvenanceError::RegistryNotConfigured))
    );

    s.wire_registry();
    assert_eq!(
        s.escrow.try_sync_campaign_provenance(&99),
        Err(Ok(ProvenanceError::CampaignNotFound))
    );
    assert_eq!(
        s.escrow.try_sync_campaign_provenance(&campaign_id),
        Err(Ok(ProvenanceError::HarvestNotRecorded))
    );
    assert_eq!(
        s.escrow.try_sync_order_provenance(&99),
        Err(Ok(ProvenanceError::OrderNotFound))
    );
    let order_id = s.escrow.create_order(&s.buyer, &campaign_id, &1_000);
    assert_eq!(
        s.escrow.try_sync_order_provenance(&order_id),
        Err(Ok(ProvenanceError::OrderNotConfirmed))
    );

    s.escrow.pause(&s.guardian);
    assert_eq!(
        s.escrow.try_sync_campaign_provenance(&campaign_id),
        Err(Ok(ProvenanceError::ContractPaused))
    );
    assert_eq!(
        s.escrow.try_sync_order_provenance(&order_id),
        Err(Ok(ProvenanceError::ContractPaused))
    );
}
