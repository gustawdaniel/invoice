import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const prisma = vi.hoisted(() => ({
    clients: {count: vi.fn(async ({where}: any) => (where.id === 'mine' && where.companyId === 'c1' ? 1 : 0))},
    invoices: {
        create: vi.fn(async ({data}: any) => data),
        update: vi.fn(async ({data}: any) => data),
        findFirst: vi.fn(async () => ({id: 'i1', ksefNumber: null})),
    },
}));
vi.mock('../../db', () => ({prisma}));

import {addInvoice} from './addInvoice';
import {updateInvoice} from './updateInvoice';

const invoice = (clientId: string) => ({
    number: '1', clientId, issueDate: '2026-12-01', saleDate: '2026-12-01', deadlineDate: '2026-12-15', issuePlace: '',
    currency: 'PLN', lang: 'pl', paymentForm: '14d', items: [], issuerName: '', bankAccountNumber: '', publicNote: '', privateNote: '',
});

async function send(method: 'POST' | 'PUT', clientId: string) {
    const app = Fastify();
    await app.register(sensible);
    app.addHook('onRequest', async (req) => { (req as any).companyId = 'c1'; });
    app.post('/invoices', addInvoice as any);
    app.put('/invoices/:id', updateInvoice as any);
    return app.inject({method, url: method === 'POST' ? '/invoices' : '/invoices/i1', payload: invoice(clientId)});
}

describe('the client of an invoice belongs to its company', () => {
    beforeEach(() => vi.clearAllMocks());

    it.each(['POST', 'PUT'] as const)('%s refuses a client of another company', async (method) => {
        expect((await send(method, 'theirs')).statusCode).toBe(400);
        expect(prisma.invoices.create).not.toHaveBeenCalled();
        expect(prisma.invoices.update).not.toHaveBeenCalled();
    });

    it.each(['POST', 'PUT'] as const)('%s takes an own client', async (method) => {
        expect((await send(method, 'mine')).statusCode).toBe(200);
    });
});
