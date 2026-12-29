# bank-sync (optional)

Copies operations of chosen bank accounts from [VaultTrack](https://vaulttrack.org) to the books in openinvoice, one way.
It uses the public MCP server of each, so neither app knows about the other: turn it off and both work as before.

- An operation already in the books is skipped, also one typed in by hand (same account and amount, at most 3 days apart).
- A payment naming an issued invoice, or from its client, for the exact unpaid amount: the invoice is marked as paid.
- Transfers between own accounts and the categories you map are booked as `auto`. Everything else waits in `review`.
- A row typed in by hand in VaultTrack that no bank confirmed is left out and reported.
- It only adds. What is in the books already is never changed or deleted.

`sync(config, keys, {apply})` in `sync.mjs`; without `apply` it only returns what it would add. Config:

```json
{
  "enabled": true,
  "vaulttrack": "https://api.vaulttrack.org/mcp",
  "openinvoice": "https://api.openinvoice.in/mcp",
  "companyId": "...",
  "from": "2026-01-01",
  "accounts": [{"id": "VaultTrack account id", "bank": "mybank", "account": "name in openinvoice", "currency": "PLN"}],
  "ownAccounts": ["VaultTrack names of the company's accounts"],
  "categories": {"Fees:Account": "bank_fee"}
}
```

Keys: a VaultTrack agent key (`read` is enough) and an openinvoice agent key. Tests: `node --test tools/bank-sync/`.
