// Decides what a bank feed adds to the books. Pure functions: no network, no writes.

const DAY = 86_400_000;
const days = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY;
const grosze = (n) => Math.round(n * 100);
const words = (s) => (s ?? '').toLowerCase().replace(/ł/g, 'l').normalize('NFD').replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9]+/g, ' ').trim();

// A row typed in by hand in VaultTrack can be an estimate and change later; the books take only what a bank reported
export function fromBank(row) {
    if (row.external_id) return true;
    const {sources = []} = JSON.parse(row.data_json || '{}');
    return sources.some((s) => s.kind === 'bank-api');
}

export const externalId = (row) => `vaulttrack:${row.id}`;

// Operations not in the books yet. One already there under another id (typed in by hand, loaded from a statement) is
// recognised by account, amount and a day at most 3 days away; each one in the books stands for one operation only.
export function missing(rows, booked) {
    const ids = new Set(booked.map((t) => t.externalId));
    const incoming = new Set(rows.map(externalId));
    const free = booked.filter((t) => !incoming.has(t.externalId));
    const pairs = rows.filter((r) => !ids.has(externalId(r))).flatMap((row) => free
        .filter((t) => t.account === row.account && t.currency === row.currency
            && grosze(t.amount) === grosze(row.amount) && days(t.date, row.date) <= 3)
        .map((t) => ({row, t, gap: days(t.date, row.date)})));
    const matched = new Set(), used = new Set();
    // the closest day first, so equal amounts pair up right
    for (const {row, t} of pairs.sort((a, b) => a.gap - b.gap)) {
        if (matched.has(row) || used.has(t)) continue;
        matched.add(row);
        used.add(t);
    }
    return rows.filter((r) => !ids.has(externalId(r)) && !matched.has(r));
}

const gross = (inv) => inv.items.reduce((sum, i) => sum + grosze(i.quantity * i.priceNet) + grosze(i.quantity * i.priceNet * i.vat.value), 0);

const isOpen = (inv, row) => inv.livemode && (inv.ksefNumber || inv.outsideKsef) && !inv.paid
    && inv.currency === row.currency && inv.issueDate <= row.date;

// The one issued, unpaid invoice this payment settles in full: named by its number, or the only one of this client and amount
export function paidInvoice(row, invoices) {
    if (row.amount <= 0) return null;
    const exact = invoices.filter((inv) => isOpen(inv, row) && gross(inv) === grosze(row.amount));
    const text = `${row.payee} ${row.memo}`;
    const named = exact.filter((inv) => new RegExp(`(?<!\\d)${inv.number.replace(/[^\w]/g, '\\$&')}(?!\\d)`).test(text));
    if (named.length) return named.length === 1 ? named[0] : null;
    // a title that names some other invoice is for a human
    if (/\d+\/\d{2}\/\d{4}/.test(text)) return null;
    const payer = words(row.payee);
    if (payer.length < 10) return null;
    // banks cut long names
    const same = exact.filter((inv) => {
        const client = words(inv.client?.name);
        return client.length >= 10 && (client.startsWith(payer) || payer.startsWith(client));
    });
    return same.length === 1 ? same[0] : null;
}

// Only what is certain is booked as `auto`, the rest waits for a human in `review`
export function classify(row, {invoices, ownAccounts, categories}) {
    const other = /^\[(.+)]$/.exec(row.category ?? '')?.[1];
    if (other && ownAccounts.includes(other)) return {kind: 'own_transfer', status: 'auto'};
    const invoice = paidInvoice(row, invoices);
    if (invoice) return {kind: 'sale_payment', status: 'auto', invoice_id: invoice.id};
    const kind = row.amount < 0 ? categories[row.category] : undefined;
    return kind ? {kind, status: 'auto'} : {kind: 'unclassified', status: 'review'};
}

export function plan(rows, booked, context) {
    const open = [...context.invoices];
    return missing(rows, booked).sort((a, b) => a.date.localeCompare(b.date)).map((row) => {
        const booking = classify(row, {...context, invoices: open});
        // an invoice is paid once
        if (booking.invoice_id) open.splice(open.findIndex((inv) => inv.id === booking.invoice_id), 1);
        return {
            external_id: externalId(row), bank: row.bank, account: row.account, date: row.date, amount: row.amount,
            currency: row.currency, description: [row.payee, row.memo].filter(Boolean).join(', ') || '(no text from the bank)',
            bank_category: row.category ?? '', ...booking,
        };
    });
}
