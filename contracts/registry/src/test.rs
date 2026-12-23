#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

fn setup_test() -> (
    Env,
    RegistryContractClient<'static>,
    Address,
    Address,
    Address,
    Address,
    Address,
    Address,
) {
    let env = Env::default();
    env.mock_all_auths();

    let admin = Address::generate(&env);
    let escrow_contract = env.register(RegistryContract, ());
    let production_contract = env.register(RegistryContract, ());
    let unauthorized_contract = env.register(RegistryContract, ());
    let farmer_one = Address::generate(&env);
    let farmer_two = Address::generate(&env);
    let registry_id = env.register(RegistryContract, ());
    let client = RegistryContractClient::new(&env, &registry_id);

    client.initialize(&admin, &escrow_contract, &production_contract);

    (
        env,
        client,
        admin,
        escrow_contract,
        production_contract,
        unauthorized_contract,
        farmer_one,
        farmer_two,
    )
}

#[test]
fn test_registry_initializes_correctly() {
    let (_env, client, _admin, escrow_contract, production_contract, _, _, _) = setup_test();

    let refs = client.get_contract_refs();
    assert_eq!(
        refs,
        ContractRefs {
            escrow_contract,
            production_contract
        }
    );
}

#[test]
fn test_registry_cannot_initialize_twice() {
    let (_env, client, admin, escrow_contract, production_contract, _, _, _) = setup_test();

    let result = client.try_initialize(&admin, &escrow_contract, &production_contract);
    assert_eq!(
        result.unwrap_err().unwrap(),
        RegistryError::AlreadyInitialized
    );
}

#[test]
fn test_initialize_requires_admin_auth() {
    // Issue #843: initialize() must require the admin's authorization, so a
    // front-runner who never signed cannot seize admin on a fresh deploy.
    // Deliberately no mock_all_auths() — the caller must prove they control
    // the admin address or the call is rejected before any state is written.
    let env = Env::default();

    let attacker = Address::generate(&env);
    let escrow_contract = env.register(RegistryContract, ());
    let production_contract = env.register(RegistryContract, ());

    let contract_id = env.register(RegistryContract, ());
    let client = RegistryContractClient::new(&env, &contract_id);

    // The attacker did not authorize `initialize`, so require_auth() traps.
    let result = client.try_initialize(&attacker, &escrow_contract, &production_contract);
    assert!(result.is_err());

    // No state was written — no admin / schema version / contract refs were
    // persisted.
    let readback = client.try_get_admin();
    assert_eq!(
        readback.unwrap_err().unwrap(),
        RegistryError::NotInitialized
    );
    assert_eq!(client.get_schema_version(), 0);
    let refs = client.try_get_contract_refs();
    assert_eq!(refs.unwrap_err().unwrap(), RegistryError::NotInitialized);
}

#[test]
fn test_register_new_farmer() {
    let (_env, client, _, _, _, _, farmer_one, _) = setup_test();

    client.register_farmer(&farmer_one);

    assert!(client.is_farmer_registered(&farmer_one));
    let farmer = client.get_farmer(&farmer_one).unwrap();
    assert_eq!(farmer.address, farmer_one);

    let farmers = client.get_farmers(&0, &50);
    assert_eq!(farmers.len(), 1);
    assert_eq!(farmers.get(0).unwrap(), farmer_one);
}

#[test]
fn test_duplicate_farmer_registration_fails() {
    let (_env, client, _, _, _, _, farmer_one, _) = setup_test();

    client.register_farmer(&farmer_one);

    let result = client.try_register_farmer(&farmer_one);
    assert_eq!(
        result.unwrap_err().unwrap(),
        RegistryError::FarmerAlreadyRegistered
    );

    let farmers = client.get_farmers(&0, &50);
    assert_eq!(farmers.len(), 1);
}

#[test]
fn test_register_campaign_from_authorized_production_contract() {
    let (_env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);

    client.register_campaign(&production_contract, &100, &farmer_one, &Some(44));

    let campaign = client.get_campaign(&100).unwrap();
    assert_eq!(
        campaign,
        CampaignRecord {
            campaign_id: 100,
            farmer: farmer_one,
            source_contract: production_contract,
            linked_escrow_order_id: Some(44),
        }
    );
}

#[test]
fn test_register_campaign_from_authorized_escrow_contract() {
    let (_env, client, _, escrow_contract, _, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);

    client.register_campaign(&escrow_contract, &101, &farmer_one, &Some(88));

    let campaigns = client.get_campaigns(&0, &50);
    assert_eq!(campaigns.len(), 1);
    assert_eq!(campaigns.get(0).unwrap().source_contract, escrow_contract);
}

#[test]
fn test_unauthorized_campaign_registration_is_rejected() {
    let (_env, client, _, _, _, unauthorized_contract, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);

    let result = client.try_register_campaign(&unauthorized_contract, &200, &farmer_one, &None);
    assert_eq!(
        result.unwrap_err().unwrap(),
        RegistryError::UnauthorizedContract
    );

    let campaigns = client.get_campaigns(&0, &50);
    assert_eq!(campaigns.len(), 0);
}

#[test]
fn test_multiple_campaigns_are_indexed_per_farmer() {
    let (_env, client, _, escrow_contract, production_contract, _, farmer_one, farmer_two) =
        setup_test();
    client.register_farmer(&farmer_one);
    client.register_farmer(&farmer_two);

    client.register_campaign(&production_contract, &1, &farmer_one, &Some(10));
    client.register_campaign(&escrow_contract, &2, &farmer_one, &Some(11));
    client.register_campaign(&production_contract, &3, &farmer_two, &Some(12));

    let farmer_one_campaigns = client.get_farmer_campaigns(&farmer_one, &0, &50);
    assert_eq!(farmer_one_campaigns.len(), 2);
    assert_eq!(farmer_one_campaigns.get(0).unwrap().campaign_id, 1);
    assert_eq!(farmer_one_campaigns.get(1).unwrap().campaign_id, 2);

    let farmer_two_campaigns = client.get_farmer_campaigns(&farmer_two, &0, &50);
    assert_eq!(farmer_two_campaigns.len(), 1);
    assert_eq!(farmer_two_campaigns.get(0).unwrap().campaign_id, 3);
}

#[test]
fn test_get_all_campaigns_returns_complete_results() {
    let (_env, client, _, _, production_contract, _, farmer_one, farmer_two) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_farmer(&farmer_two);

    client.register_campaign(&production_contract, &10, &farmer_one, &Some(50));
    client.register_campaign(&production_contract, &11, &farmer_two, &None);

    let all_campaigns = client.get_campaigns(&0, &50);
    assert_eq!(all_campaigns.len(), 2);
    assert_eq!(all_campaigns.get(0).unwrap().campaign_id, 10);
    assert_eq!(all_campaigns.get(1).unwrap().campaign_id, 11);
}

#[test]
fn test_empty_campaign_lists_are_handled_safely() {
    let (env, client, _, _, _, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);

    let all_campaigns = client.get_campaigns(&0, &50);
    assert_eq!(all_campaigns, Vec::new(&env));

    let farmer_campaigns = client.get_farmer_campaigns(&farmer_one, &0, &50);
    assert_eq!(farmer_campaigns, Vec::new(&env));
}

#[test]
fn test_campaign_registration_requires_registered_farmer() {
    let (_env, client, _, _, production_contract, _, farmer_one, _) = setup_test();

    let result = client.try_register_campaign(&production_contract, &500, &farmer_one, &None);
    assert_eq!(
        result.unwrap_err().unwrap(),
        RegistryError::FarmerNotRegistered
    );

    let campaigns = client.get_campaigns(&0, &50);
    assert_eq!(campaigns.len(), 0);
}

#[test]
fn test_invalid_farmer_addresses_are_rejected() {
    let (_env, client, _, escrow_contract, _production_contract, _, _farmer_one, _) = setup_test();

    let register_result = client.try_register_farmer(&escrow_contract);
    assert_eq!(
        register_result.unwrap_err().unwrap(),
        RegistryError::InvalidFarmerAddress
    );
}

#[test]
fn test_repeated_campaign_entries_do_not_corrupt_state() {
    let (_env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);

    client.register_campaign(&production_contract, &700, &farmer_one, &Some(99));

    let duplicate_result =
        client.try_register_campaign(&production_contract, &700, &farmer_one, &Some(100));
    assert_eq!(
        duplicate_result.unwrap_err().unwrap(),
        RegistryError::CampaignAlreadyRegistered
    );

    let all_campaigns = client.get_campaigns(&0, &50);
    assert_eq!(all_campaigns.len(), 1);
    assert_eq!(
        all_campaigns.get(0).unwrap().linked_escrow_order_id,
        Some(99)
    );

    let farmer_campaigns = client.get_farmer_campaigns(&farmer_one, &0, &50);
    assert_eq!(farmer_campaigns.len(), 1);
}

// ── On-chain farmer reputation (Issue #592) ─────────────────────────────────

#[test]
fn test_reputation_starts_at_zero_for_unknown_farmer() {
    let (_env, client, _, _, _, _, farmer_one, _) = setup_test();

    let rep = client.get_reputation(&farmer_one);
    assert_eq!(
        rep,
        ReputationRecord {
            score: 0,
            completed_orders: 0,
            disputed_orders: 0
        }
    );
}

#[test]
fn test_reputation_accumulates_across_successful_orders() {
    let (_env, client, _, escrow_contract, _, _, farmer_one, _) = setup_test();

    client.record_order_outcome(&escrow_contract, &farmer_one, &None);
    client.record_order_outcome(&escrow_contract, &farmer_one, &None);
    let rep = client.record_order_outcome(&escrow_contract, &farmer_one, &None);

    assert_eq!(rep.completed_orders, 3);
    assert_eq!(rep.disputed_orders, 0);
    assert_eq!(rep.score, 30);
    assert_eq!(client.get_reputation(&farmer_one), rep);
}

#[test]
fn test_reputation_penalized_on_dispute_refund_to_buyer() {
    let (_env, client, _, escrow_contract, _, _, farmer_one, _) = setup_test();

    client.record_order_outcome(&escrow_contract, &farmer_one, &None);
    let rep = client.record_order_outcome(&escrow_contract, &farmer_one, &Some(10_000u32));

    // +10 for the completed order, then a full-refund dispute applies the max penalty.
    assert_eq!(rep.completed_orders, 1);
    assert_eq!(rep.disputed_orders, 1);
    assert_eq!(rep.score, 10 - 15);
}

#[test]
fn test_reputation_rewarded_when_dispute_released_to_farmer() {
    let (_env, client, _, escrow_contract, _, _, farmer_one, _) = setup_test();

    let rep = client.record_order_outcome(&escrow_contract, &farmer_one, &Some(0u32));

    assert_eq!(rep.disputed_orders, 1);
    assert_eq!(rep.score, 10);
}

#[test]
fn test_reputation_split_dispute_is_proportional() {
    let (_env, client, _, escrow_contract, _, _, farmer_one, _) = setup_test();

    // 50/50 split: half the completion reward, half the dispute penalty.
    let rep = client.record_order_outcome(&escrow_contract, &farmer_one, &Some(5_000u32));

    assert_eq!(rep.score, 5 - 7); // (10_000-5000)*10/10_000 - 5000*15/10_000
}

#[test]
fn test_reputation_update_from_production_contract_is_authorized() {
    let (_env, client, _, _, production_contract, _, farmer_one, _) = setup_test();

    let rep = client.record_order_outcome(&production_contract, &farmer_one, &None);
    assert_eq!(rep.score, 10);
}

#[test]
fn test_reputation_update_from_unauthorized_caller_fails() {
    let (_env, client, _, _, _, unauthorized_contract, farmer_one, _) = setup_test();

    let result = client.try_record_order_outcome(&unauthorized_contract, &farmer_one, &None);
    assert_eq!(
        result.unwrap_err().unwrap(),
        RegistryError::UnauthorizedContract
    );

    // No score should have been written for a rejected call.
    assert_eq!(client.get_reputation(&farmer_one).score, 0);
}

#[test]
fn test_reputation_is_tracked_independently_per_farmer() {
    let (_env, client, _, escrow_contract, _, _, farmer_one, farmer_two) = setup_test();

    client.record_order_outcome(&escrow_contract, &farmer_one, &None);
    client.record_order_outcome(&escrow_contract, &farmer_two, &Some(10_000u32));

    assert_eq!(client.get_reputation(&farmer_one).score, 10);
    // buyer_share_bps=10_000 (fully refunded): reward = 0, penalty = full
    // DISPUTE_PENALTY_POINTS (15), same formula as
    // test_reputation_split_dispute_is_proportional.
    assert_eq!(client.get_reputation(&farmer_two).score, -15);
}

// ---------------------------------------------------------------------------
// Upgrade, guardian, pause (Issue #757)
// ---------------------------------------------------------------------------

#[test]
fn test_upgrade_bypassing_governance_rejected() {
    let (env, client, _, _, _, _, _, _) = setup_test();
    let attacker = Address::generate(&env);
    let dummy_wasm_hash = BytesN::from_array(&env, &[9u8; 32]);
    let result = client.try_upgrade(&attacker, &dummy_wasm_hash);
    assert_eq!(result.unwrap_err().unwrap(), RegistryError::NotAdmin);
}

#[test]
fn test_guardian_pause_blocks_register_farmer_governance_only_unpauses() {
    let (env, client, admin, _, _, _, farmer_one, _) = setup_test();

    let guardian = Address::generate(&env);
    client.set_guardian(&admin, &guardian);

    client.pause(&guardian);
    assert!(client.is_paused());

    let result = client.try_register_farmer(&farmer_one);
    assert_eq!(result.unwrap_err().unwrap(), RegistryError::ContractPaused);

    let err = client.try_unpause(&guardian).unwrap_err().unwrap();
    assert_eq!(err, RegistryError::NotAdmin);

    client.unpause(&admin);
    assert!(!client.is_paused());
    client.register_farmer(&farmer_one);
    assert!(client.is_farmer_registered(&farmer_one));
}

// ── Provenance registry: mint_batch farmer-identity validation (Issue #754 audit) ──

#[test]
fn test_mint_batch_rejects_farmer_mismatch() {
    let (env, client, _, _, production_contract, _, farmer_one, farmer_two) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_farmer(&farmer_two);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);

    // Campaign 1 belongs to farmer_one; a caller-supplied farmer_two must be
    // rejected rather than minting a batch that misattributes provenance.
    let result = client.try_mint_batch(
        &production_contract,
        &1,
        &farmer_two,
        &String::from_str(&env, "Maize"),
        &0,
        &100,
        &String::from_str(&env, "kg"),
    );
    assert_eq!(
        result.unwrap_err().unwrap(),
        RegistryError::InvalidFarmerAddress
    );
}

#[test]
fn test_mint_batch_succeeds_for_matching_farmer() {
    let (env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);

    let batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Maize"),
        &0,
        &100,
        &String::from_str(&env, "kg"),
    );

    let batch = client.get_batch(&batch_id).unwrap();
    assert_eq!(batch.farmer, farmer_one);
    assert_eq!(batch.campaign_id, 1);
    assert_eq!(batch.crop, String::from_str(&env, "Maize"));
    assert_eq!(batch.quantity, 100);
    assert_eq!(batch.unit, String::from_str(&env, "kg"));
}

#[test]
fn test_mint_batch_link_order_provenance_lifecycle() {
    let (env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);

    let batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Wheat"),
        &100,
        &500,
        &String::from_str(&env, "kg"),
    );

    client.link_batch_to_order(&production_contract, &batch_id, &42);

    let batch = client.get_batch(&batch_id).unwrap();
    assert_eq!(batch.batch_id, batch_id);
    assert_eq!(batch.farmer, farmer_one);
    assert_eq!(batch.unit, String::from_str(&env, "kg"));

    let history = client.get_batch_history(&42);
    assert_eq!(history.len(), 1);
    assert_eq!(history.get(0).unwrap().batch_id, batch_id);
}

#[test]
fn test_link_batch_to_order_duplicate_link_rejected() {
    let (env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);

    let batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Wheat"),
        &100,
        &500,
        &String::from_str(&env, "kg"),
    );

    client.link_batch_to_order(&production_contract, &batch_id, &42);

    let dup_res = client.try_link_batch_to_order(&production_contract, &batch_id, &42);
    assert_eq!(
        dup_res.unwrap_err().unwrap(),
        RegistryError::OrderBatchLinkExists
    );
}

#[test]
fn test_mint_batch_unauthorized_source_rejected() {
    let (env, client, _, _, production_contract, unauthorized_contract, farmer_one, _) =
        setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);

    let res = client.try_mint_batch(
        &unauthorized_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Wheat"),
        &100,
        &500,
        &String::from_str(&env, "kg"),
    );
    assert_eq!(
        res.unwrap_err().unwrap(),
        RegistryError::UnauthorizedContract
    );
}

// ---------------------------------------------------------------------------
// Issue #1248: overflow-safe registry pagination
// ---------------------------------------------------------------------------

#[test]
fn test_get_farmers_pagination_boundaries_and_overflow() {
    let (_env, client, _, _, _, _, farmer_one, farmer_two) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_farmer(&farmer_two);

    // Zero limit returns an empty page.
    assert_eq!(client.get_farmers(&0, &0).len(), 0);

    // Exact boundary: page starting at the last index returns exactly one.
    let last = client.get_farmers(&1, &50);
    assert_eq!(last.len(), 1);
    assert_eq!(last.get(0).unwrap(), farmer_two);

    // start == count and start past the end both return empty.
    assert_eq!(client.get_farmers(&2, &50).len(), 0);
    assert_eq!(client.get_farmers(&100, &50).len(), 0);

    // Near-u32::MAX must not trap (start + limit would overflow).
    assert_eq!(client.get_farmers(&u32::MAX, &50).len(), 0);
    assert_eq!(client.get_farmers(&(u32::MAX - 1), &50).len(), 0);
}

#[test]
fn test_get_campaigns_pagination_boundaries_and_overflow() {
    let (_env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &10, &farmer_one, &None);
    client.register_campaign(&production_contract, &11, &farmer_one, &None);

    assert_eq!(client.get_campaigns(&0, &0).len(), 0);

    let last = client.get_campaigns(&1, &50);
    assert_eq!(last.len(), 1);
    assert_eq!(last.get(0).unwrap().campaign_id, 11);

    assert_eq!(client.get_campaigns(&2, &50).len(), 0);
    assert_eq!(client.get_campaigns(&100, &50).len(), 0);

    // Near-u64::MAX must not trap (start + limit would overflow).
    assert_eq!(client.get_campaigns(&u64::MAX, &50).len(), 0);
    assert_eq!(client.get_campaigns(&(u64::MAX - 1), &50).len(), 0);
}

#[test]
fn test_get_farmer_campaigns_pagination_boundaries_and_overflow() {
    let (_env, client, _, _, production_contract, _, farmer_one, farmer_two) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_farmer(&farmer_two);
    client.register_campaign(&production_contract, &10, &farmer_one, &None);
    client.register_campaign(&production_contract, &11, &farmer_one, &None);
    client.register_campaign(&production_contract, &12, &farmer_two, &None);

    assert_eq!(client.get_farmer_campaigns(&farmer_one, &0, &0).len(), 0);

    let last = client.get_farmer_campaigns(&farmer_one, &1, &50);
    assert_eq!(last.len(), 1);
    assert_eq!(last.get(0).unwrap().campaign_id, 11);

    assert_eq!(client.get_farmer_campaigns(&farmer_one, &2, &50).len(), 0);
    assert_eq!(client.get_farmer_campaigns(&farmer_one, &100, &50).len(), 0);

    // Near-u64::MAX must not trap (start + limit would overflow).
    assert_eq!(
        client
            .get_farmer_campaigns(&farmer_one, &u64::MAX, &50)
            .len(),
        0
    );
    assert_eq!(
        client
            .get_farmer_campaigns(&farmer_one, &(u64::MAX - 1), &50)
            .len(),
        0
    );
}

#[test]
fn test_batch_to_order_provenance_links_bounded_and_paginated() {
    let (env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);

    let batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Maize"),
        &100,
        &500,
        &String::from_str(&env, "kg"),
    );

    for order_id in 1..=50u64 {
        client.link_batch_to_order(&production_contract, &batch_id, &order_id);
    }

    let batch = client.get_batch(&batch_id).unwrap();
    assert_eq!(batch.linked_order_count, 50);

    let err = client.try_link_batch_to_order(&production_contract, &batch_id, &51);
    assert_eq!(
        err.unwrap_err().unwrap(),
        RegistryError::ProvenanceLinkLimitReached
    );

    let page1 = client.get_batch_orders(&batch_id, &0, &20);
    assert_eq!(page1.len(), 20);
    assert_eq!(page1.get(0).unwrap(), 1);
    assert_eq!(page1.get(19).unwrap(), 20);

    let page3 = client.get_batch_orders(&batch_id, &40, &20);
    assert_eq!(page3.len(), 10);
    assert_eq!(page3.get(0).unwrap(), 41);
    assert_eq!(page3.get(9).unwrap(), 50);

    // Order -> batches direction is also bounded at 50 links
    for _ in 1..=50u64 {
        let b_id = client.mint_batch(
            &production_contract,
            &1,
            &farmer_one,
            &String::from_str(&env, "Maize"),
            &100,
            &100,
            &String::from_str(&env, "kg"),
        );
        client.link_batch_to_order(&production_contract, &b_id, &999);
    }
    let overflow_batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Maize"),
        &100,
        &100,
        &String::from_str(&env, "kg"),
    );
    let order_cap_err =
        client.try_link_batch_to_order(&production_contract, &overflow_batch_id, &999);
    assert_eq!(
        order_cap_err.unwrap_err().unwrap(),
        RegistryError::ProvenanceLinkLimitReached
    );

    let history = client.get_batch_history(&999);
    assert_eq!(history.len(), 50);
    let paged = client.get_batch_history_page(&999, &45, &10);
    assert_eq!(paged.len(), 5);
}

// ── Emergency pause policy for reputation and provenance writes (Issue #1526) ──

#[test]
fn test_paused_blocks_record_order_outcome_and_unpause_restores_it() {
    let (env, client, admin, escrow_contract, _, _, farmer_one, _) = setup_test();
    let guardian = Address::generate(&env);
    client.set_guardian(&admin, &guardian);

    client.pause(&guardian);
    assert!(client.is_paused());

    let paused_err = client
        .try_record_order_outcome(&escrow_contract, &farmer_one, &None)
        .unwrap_err()
        .unwrap();
    assert_eq!(paused_err, RegistryError::ContractPaused);

    let rep_while_paused = client.get_reputation(&farmer_one);
    assert_eq!(rep_while_paused.completed_orders, 0);
    assert_eq!(rep_while_paused.disputed_orders, 0);
    assert_eq!(rep_while_paused.score, 0);

    client.unpause(&admin);
    assert!(!client.is_paused());

    let rep_after = client.record_order_outcome(&escrow_contract, &farmer_one, &None);
    assert_eq!(rep_after.completed_orders, 1);
    assert_eq!(rep_after.score, 10);
}

#[test]
fn test_paused_blocks_mint_batch_and_leaves_storage_unchanged() {
    let (env, client, admin, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);
    let guardian = Address::generate(&env);
    client.set_guardian(&admin, &guardian);

    client.pause(&guardian);
    let paused_err = client
        .try_mint_batch(
            &production_contract,
            &1,
            &farmer_one,
            &String::from_str(&env, "Maize"),
            &100,
            &250,
            &String::from_str(&env, "kg"),
        )
        .unwrap_err()
        .unwrap();
    assert_eq!(paused_err, RegistryError::ContractPaused);
    assert!(client.get_batch(&1).is_none());

    client.unpause(&admin);
    let batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Maize"),
        &100,
        &250,
        &String::from_str(&env, "kg"),
    );
    let batch = client.get_batch(&batch_id).unwrap();
    assert_eq!(batch.farmer, farmer_one);
    assert_eq!(batch.quantity, 250);
}

#[test]
fn test_paused_blocks_link_batch_to_order_and_read_queries_still_work() {
    let (env, client, admin, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);
    let batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Wheat"),
        &100,
        &500,
        &String::from_str(&env, "kg"),
    );

    let guardian = Address::generate(&env);
    client.set_guardian(&admin, &guardian);
    client.pause(&guardian);
    let paused_err = client
        .try_link_batch_to_order(&production_contract, &batch_id, &42)
        .unwrap_err()
        .unwrap();
    assert_eq!(paused_err, RegistryError::ContractPaused);

    // Read-only queries remain available while paused and reflect no new link.
    assert!(client.get_batch(&batch_id).is_some());
    assert_eq!(client.get_batch_history(&42).len(), 0);
    assert_eq!(client.get_batch_orders(&batch_id, &0, &10).len(), 0);

    client.unpause(&admin);
    client.link_batch_to_order(&production_contract, &batch_id, &42);
    let history = client.get_batch_history(&42);
    assert_eq!(history.len(), 1);
    assert_eq!(history.get(0).unwrap().batch_id, batch_id);
}

#[test]
fn test_paused_blocks_register_campaign_and_unpause_restores_it() {
    let (env, client, admin, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    let guardian = Address::generate(&env);
    client.set_guardian(&admin, &guardian);

    client.pause(&guardian);
    let paused_err = client
        .try_register_campaign(&production_contract, &1, &farmer_one, &None)
        .unwrap_err()
        .unwrap();
    assert_eq!(paused_err, RegistryError::ContractPaused);
    assert!(client.get_campaign(&1).is_none());

    client.unpause(&admin);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);
    let campaign = client.get_campaign(&1).unwrap();
    assert_eq!(campaign.farmer, farmer_one);
}

#[test]
fn test_mint_batch_validates_crop_quantity_and_unit() {
    let (env, client, _, _, production_contract, _, farmer_one, _) = setup_test();
    client.register_farmer(&farmer_one);
    client.register_campaign(&production_contract, &1, &farmer_one, &None);

    // Non-positive quantity rejected
    assert_eq!(
        client
            .try_mint_batch(
                &production_contract,
                &1,
                &farmer_one,
                &String::from_str(&env, "Maize"),
                &100,
                &0,
                &String::from_str(&env, "kg"),
            )
            .unwrap_err()
            .unwrap(),
        RegistryError::InvalidBatchInput
    );
    // Empty or whitespace-only crop rejected
    assert_eq!(
        client
            .try_mint_batch(
                &production_contract,
                &1,
                &farmer_one,
                &String::from_str(&env, "   "),
                &100,
                &500,
                &String::from_str(&env, "kg"),
            )
            .unwrap_err()
            .unwrap(),
        RegistryError::InvalidBatchInput
    );
    // Empty or whitespace-only unit rejected
    assert_eq!(
        client
            .try_mint_batch(
                &production_contract,
                &1,
                &farmer_one,
                &String::from_str(&env, "Maize"),
                &100,
                &500,
                &String::from_str(&env, ""),
            )
            .unwrap_err()
            .unwrap(),
        RegistryError::InvalidBatchInput
    );
    assert_eq!(
        client
            .try_mint_batch(
                &production_contract,
                &1,
                &farmer_one,
                &String::from_str(&env, "Maize"),
                &100,
                &500,
                &String::from_str(&env, "  \t "),
            )
            .unwrap_err()
            .unwrap(),
        RegistryError::InvalidBatchInput
    );

    // Valid inputs succeed and preserve exact produce quantity and unit
    let batch_id = client.mint_batch(
        &production_contract,
        &1,
        &farmer_one,
        &String::from_str(&env, "Cocoa Beans"),
        &1_700_000_000,
        &1_250,
        &String::from_str(&env, "kg"),
    );
    let batch = client.get_batch(&batch_id).unwrap();
    assert_eq!(batch.crop, String::from_str(&env, "Cocoa Beans"));
    assert_eq!(batch.quantity, 1_250);
    assert_eq!(batch.unit, String::from_str(&env, "kg"));
    assert_eq!(batch.harvest_date, 1_700_000_000);
}
