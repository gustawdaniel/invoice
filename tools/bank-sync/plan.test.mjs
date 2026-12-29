import assert from 'node:assert/strict';
import {test} from 'node:test';
import {fromBank, missing, paidInvoice, plan} from './plan.mjs';

const row = (o) => ({id: 'a1', bank: 'x', account: 'Main', currency: 'PLN', date: '2026-03-10', amount: 100, payee: '', memo: '', category: '', ...o});
const booked = (o) => ({externalId: 'manual:1', account: 'Main', currency: 'PLN', date: '2026-03-10', amount: 100, ...o});
const invoice = (o) => ({id: 'i1', number: '0002/03/2026', issueDate: '2026-03-01', currency: 'PLN', paid: 0, livemode: true, ksefNumber: 'k',
    client: {name: 'Example Bakery Anna Nowak'}, items: [{quantity: 1, priceNet: 100, vat: {value: 0}}], ...o});
const context = {invoices: [invoice()], ownAccounts: ['Company savings'], categories: {'Fees:Account': 'bank_fee'}};

test('rows typed in by hand are left out, unless a bank confirmed them', () => {
    assert.equal(fromBank({external_id: null, data_json: '{"sources":[{"kind":"manual"}]}'}), false);
    assert.equal(fromBank({external_id: null, data_json: null}), false);
    assert.equal(fromBank({external_id: 'bank:1'}), true);
    assert.equal(fromBank({external_id: null, data_json: '{"sources":[{"kind":"manual"},{"kind":"bank-api"}]}'}), true);
});

test('a second run and an operation typed in by hand add nothing', () => {
    assert.equal(missing([row()], [booked({externalId: 'vaulttrack:a1', amount: 999})]).length, 0);
    assert.equal(missing([row()], [booked({date: '2026-03-12'})]).length, 0);
    for (const other of [{date: '2026-03-14'}, {account: 'Other'}, {amount: 100.01}, {currency: 'EUR'}]) assert.equal(missing([row()], [booked(other)]).length, 1);
});

test('one booked operation stands for one of two equal ones, the closest', () => {
    const left = missing([row({id: 'a1', date: '2026-03-08'}), row({id: 'a2'})], [booked()]);
    assert.deepEqual(left.map((r) => r.id), ['a1']);
    // the booked one belongs to a1, so it does not hide a2
    assert.equal(missing([row({id: 'a1'}), row({id: 'a2'})], [booked({externalId: 'vaulttrack:a1'})]).length, 1);
});

test('an invoice is found by its number or by the client, only for the exact amount', () => {
    assert.equal(paidInvoice(row({memo: 'FV 0002/03/2026'}), [invoice()])?.id, 'i1');
    assert.equal(paidInvoice(row({payee: 'EXAMPLE BAKERY ANNA NOW'}), [invoice()])?.id, 'i1');
    assert.equal(paidInvoice(row({memo: '0002/03/2026', amount: 99}), [invoice()]), null);
    assert.equal(paidInvoice(row({memo: '10002/03/2026'}), [invoice()]), null);
    assert.equal(paidInvoice(row({payee: 'Example Bakery Anna Nowak', memo: '0001/03/2026'}), [invoice()]), null);
    assert.equal(paidInvoice(row({payee: 'Example Bakery Anna Nowak'}), [invoice(), invoice({id: 'i2'})]), null);
    for (const o of [{paid: 100}, {livemode: false}, {ksefNumber: null}, {issueDate: '2026-04-01'}]) {
        assert.equal(paidInvoice(row({memo: '0002/03/2026'}), [invoice(o)]), null);
    }
});

test('only certain operations are booked, an invoice is paid once', () => {
    const result = plan([
        row({id: 'a1', memo: '0002/03/2026'}), row({id: 'a2', memo: '0002/03/2026'}),
        row({id: 'a3', amount: -5, category: 'Fees:Account'}), row({id: 'a4', amount: -50, category: '[Company savings]'}),
        row({id: 'a5', amount: -70, category: '[Private account]'}),
    ], [], context);
    assert.deepEqual(result.map((t) => [t.kind, t.status]), [['sale_payment', 'auto'], ['unclassified', 'review'], ['bank_fee', 'auto'],
        ['own_transfer', 'auto'], ['unclassified', 'review']]);
});
