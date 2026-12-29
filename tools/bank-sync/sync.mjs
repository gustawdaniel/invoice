// Copies operations of chosen bank accounts from VaultTrack to openinvoice. It talks to the public MCP server of each, so
// neither knows about the other, and with this program off both work as before.
import {fromBank, plan} from './plan.mjs';

function client(url, key) {
    let id = 0;
    return async (name, args) => {
        const res = await fetch(url, {
            method: 'POST',
            signal: AbortSignal.timeout(60_000),
            headers: {Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream'},
            body: JSON.stringify({jsonrpc: '2.0', id: ++id, method: 'tools/call', params: {name, arguments: args}}),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`${new URL(url).host} ${name}: HTTP ${res.status}`);
        const line = text.split('\n').find((l) => l.startsWith('data:'));
        const message = JSON.parse(line ? line.slice(5) : text);
        const result = message.result;
        if (message.error || result.isError) throw new Error(`${name}: ${message.error?.message ?? result.content?.[0]?.text}`);
        return JSON.parse(result.content[0].text);
    };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const shift = (date, n) => new Date(Date.parse(date) + n * 86_400_000).toISOString().slice(0, 10);

/** @param config see README.md; @param keys {vaulttrack, openinvoice}; @param apply false = only say what would be added */
export async function sync(config, keys, {apply = false, today = new Date().toISOString().slice(0, 10)} = {}) {
    if (!config.enabled) return {enabled: false, added: []};
    if (!DATE.test(config.from) || !config.accounts.every((a) => /^\w+$/.test(a.id))) throw new Error('Bad config: from or accounts');
    const vaulttrack = client(config.vaulttrack, keys.vaulttrack);
    const openinvoice = client(config.openinvoice, keys.openinvoice);

    // only the accounts from the list are ever asked for; card payments that are not booked yet can still change, so they wait a week
    const answer = await vaulttrack('query', {sql: `SELECT t.id, t.account_id, a.name AS account_name, a.currency, t.amount,
        COALESCE(t.booking_date, t.date) AS date, t.category, t.payee, t.memo, t.external_id, t.data_json
        FROM transactions t JOIN accounts a ON a.id = t.account_id
        WHERE t.account_id IN (${config.accounts.map((a) => `'${a.id}'`).join(',')})
          AND COALESCE(t.booking_date, t.date) >= '${config.from}'
          AND (t.booking_date IS NOT NULL OR t.date <= '${shift(today, -7)}')
        ORDER BY date LIMIT 2000`});
    const found = answer.rows ?? answer;
    if (!Array.isArray(found)) throw new Error('VaultTrack: unexpected answer');
    if (found.length >= 2000) throw new Error('2000 operations or more: move "from" forward');

    const accounts = new Map(config.accounts.map((a) => [a.id, a]));
    const rows = found.filter(fromBank).map((r) => {
        const target = accounts.get(r.account_id);
        if (r.currency !== target.currency) throw new Error(`${r.account_name} is in ${r.currency}, the config says ${target.currency}`);
        return {...r, payee: r.payee ?? '', memo: r.memo ?? '', bank: target.bank, account: target.account};
    });

    const company_id = config.companyId;
    const [booked, listed] = await Promise.all([
        openinvoice('list_bank_transactions', {company_id, from: shift(config.from, -3), limit: 2000}),
        openinvoice('list_invoices', {company_id}),
    ]);
    if (booked.length >= 2000) throw new Error('2000 booked operations or more: move "from" forward');
    const invoices = Array.isArray(listed) ? listed : listed.invoices;

    const added = plan(rows, booked, {invoices, ownAccounts: config.ownAccounts, categories: config.categories ?? {}});
    if (apply && added.length) {
        // the invoice first: if the run breaks here, the operation comes again and waits for a human
        for (const t of added.filter((t) => t.invoice_id)) {
            await openinvoice('record_payment', {company_id, invoice_id: t.invoice_id, paid: t.amount, payment_date: t.date});
        }
        for (let i = 0; i < added.length; i += 500) {
            await openinvoice('upsert_bank_transactions', {company_id, transactions: added.slice(i, i + 500)});
        }
    }
    return {enabled: true, read: rows.length, added, skipped: found.filter((r) => !fromBank(r)),
        invoices: Object.fromEntries(invoices.map((inv) => [inv.id, inv.number]))};
}
