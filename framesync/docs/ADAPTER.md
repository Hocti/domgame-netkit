# Adapter checklist

Provide copied `Uint8Array` payloads, stable peer ids, an authoritative active roster, a reliable
control lane, a reliable bulk lane, and an unreliable lane with a precise byte cap. Inject config,
state, and fixed-width input codecs; state/model hashes; a monotonic clock; and host term. Validate
origin ownership after decoding a relay envelope. Only a designated mesh carrier should gossip a
third party's packet; relay topologies disable that hop. Test malformed bytes, byte caps, 0/0
lockstep, loading races, loss/reorder/duplicates, timeout, hash mismatch, and recovery.
