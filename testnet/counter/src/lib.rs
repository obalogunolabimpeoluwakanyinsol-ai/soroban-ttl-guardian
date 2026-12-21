//! Minimal Soroban contract used only by this repository's live testnet proof.
//!
//! It keeps exactly two storage entries so the guardian has something to watch:
//! a persistent counter (the "COUNTER" symbol key) and a temporary value (the
//! "TEMP" symbol key) written on every increment. The temporary entry lets the
//! proof record what the RPC returns for a live temporary entry; expiry itself
//! is not observable within a run (see the note in scripts/live-proof.ts).

#![no_std]

use soroban_sdk::{contract, contractimpl, symbol_short, Env};

const COUNTER_KEY: soroban_sdk::Symbol = symbol_short!("COUNTER");
const TEMP_KEY: soroban_sdk::Symbol = symbol_short!("TEMP");

#[contract]
pub struct Counter;

#[contractimpl]
impl Counter {
    /// Increments the persistent counter, writes the temporary entry, and
    /// returns the new counter value.
    pub fn increment(env: Env) -> i128 {
        let current: i128 = env.storage().persistent().get(&COUNTER_KEY).unwrap_or(0);
        let next = current + 1;
        env.storage().persistent().set(&COUNTER_KEY, &next);
        env.storage().temporary().set(&TEMP_KEY, &next);
        next
    }

    /// Returns the persistent counter value.
    pub fn get(env: Env) -> i128 {
        env.storage().persistent().get(&COUNTER_KEY).unwrap_or(0)
    }

    /// Returns the temporary entry's value.
    pub fn temp_get(env: Env) -> i128 {
        env.storage().temporary().get(&TEMP_KEY).unwrap_or(0)
    }

    /// Rewrites the temporary entry and requests the shortest TTL the network
    /// allows for it. TTLs can only be extended, never lowered, and the network
    /// minimum temporary TTL is still hundreds of ledgers (about an hour on
    /// testnet), so the live-proof script does not attempt to wait for expiry;
    /// this function exists to document that bound.
    pub fn set_temp_short_ttl(env: Env, ttl: u32) -> u32 {
        let value: i128 = env.storage().persistent().get(&COUNTER_KEY).unwrap_or(0);
        env.storage().temporary().set(&TEMP_KEY, &value);
        env.storage()
            .temporary()
            .extend_ttl(&TEMP_KEY, u32::MAX, ttl);
        ttl
    }
}
