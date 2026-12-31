import Fastify from 'fastify';
import sensible from '@fastify/sensible';
import {beforeEach, describe, expect, it, vi} from 'vitest';

const docs = vi.hoisted(() => ({
    row: {storageKey: 'k', fileName: 'report.xml', mimeType: 'application/xml', size: 10},
}));

const prisma = vi.hoisted(() => ({
    documents: {
        findFirst: vi.fn(async () => docs.row),
        count: vi.fn(async ({where}: any) => (where.id === 'doc-mine' && where.companyId === 'c1' ? 1 : 0)),
    },
    bankTransactions: {
        findFirst: vi.fn(async () => ({id: 't1', companyId: 'c1'})),
        update: vi.fn(async ({data}: any) => data),
    },
    invoices: {
        count: vi.fn(async ({where}: any) => (where.id === 'inv-mine' && where.companyId === 'c1' ? 1 : 0)),
    },
    costs: {
        count: vi.fn(async ({where}: any) => {
            const ids: string[] = where.id?.in ?? [];
            return ids.filter((id) => id === 'cost-mine' && where.companyId === 'c1').length;
        }),
    },
    agentKeys: {
        findUnique: vi.fn(async () => null),
    },
    nbpRates: {
        findMany: vi.fn(async () => []),
    },
}));

vi.mock('./config', () => ({
    config: {
        NODE_ENV: 'test',
        JWT_SECRET: 'only-for-this-test-secret-value',
        ADMIN_EMAILS: [],
        SPACE_ENDPOINT: 'x.test',
        SPACE_REGION: 'x',
        SPACE_ACCESS_KEY: 'x',
        SPACE_SECRET_KEY: 'x',
        SPACE_BUCKET: 'x',
        MONGO_URI: 'mongodb://localhost/test',
        GOOGLE_CLIENT_ID: 'x',
        GOOGLE_CLIENT_SECRET: 'x',
        EXCHANGE_RATES_API_TOKEN: 'x',
    },
}));
vi.mock('./db', () => ({prisma}));
vi.mock('./services/s3', () => ({
    getObject: vi.fn(async () => ({Body: Buffer.from('<root/>')})),
    putPrivateObject: vi.fn(),
    deleteObject: vi.fn(),
}));

import {downloadDocument} from './controllers/documents/documents';
import {classifyTransaction} from './controllers/books/books';
import {mcp, mcpAuthHook} from './controllers/agents/mcp';
import {loadNbpRates} from './services/books/nbp';

describe('document download security headers', () => {
    async function fetchDoc(mimeType: string, fileName: string) {
        docs.row = {storageKey: 'k', fileName, mimeType, size: 10};
        const app = Fastify();
        await app.register(sensible);
        app.addHook('onRequest', async (req) => { (req as any).companyId = 'c1'; });
        app.get('/documents/:id/file', downloadDocument as any);
        return app.inject({url: '/documents/d1/file'});
    }

    it('forces attachment + sandbox + nosniff for XML and DOCX', async () => {
        for (const [mime, name] of [
            ['application/xml', 'sprawozdanie.xml'],
            ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'contract.docx'],
        ]) {
            const res = await fetchDoc(mime, name);
            expect(res.statusCode).toBe(200);
            expect(res.headers['x-content-type-options']).toBe('nosniff');
            expect(res.headers['content-security-policy']).toBe('sandbox');
            expect(res.headers['content-disposition']).toMatch(/^attachment;/);
        }
    });

    it('keeps inline + sandbox + nosniff for PDF and images', async () => {
        for (const [mime, name] of [
            ['application/pdf', 'inv.pdf'],
            ['image/png', 'scan.png'],
            ['image/jpeg', 'scan.jpg'],
            ['image/webp', 'scan.webp'],
        ]) {
            const res = await fetchDoc(mime, name);
            expect(res.statusCode).toBe(200);
            expect(res.headers['x-content-type-options']).toBe('nosniff');
            expect(res.headers['content-security-policy']).toBe('sandbox');
            expect(res.headers['content-disposition']).toMatch(/^inline;/);
        }
    });
});

describe('cross-company record links', () => {
    beforeEach(() => vi.clearAllMocks());

    async function classify(payload: Record<string, unknown>) {
        const app = Fastify();
        await app.register(sensible);
        app.addHook('onRequest', async (req) => { (req as any).companyId = 'c1'; });
        app.put('/bank-transactions/:id', classifyTransaction as any);
        return app.inject({method: 'PUT', url: '/bank-transactions/t1', payload});
    }

    it('rejects foreign invoiceId and foreign costIds', async () => {
        expect((await classify({invoiceId: 'inv-other'})).statusCode).toBe(400);
        expect((await classify({costIds: ['cost-mine', 'cost-other']})).statusCode).toBe(400);
        expect(prisma.bankTransactions.update).not.toHaveBeenCalled();
    });

    it('accepts own invoiceId and costIds', async () => {
        expect((await classify({invoiceId: 'inv-mine', costIds: ['cost-mine']})).statusCode).toBe(200);
        expect(prisma.bankTransactions.update).toHaveBeenCalledOnce();
    });
});

describe('MCP pre-auth onRequest hook', () => {
    it('rejects unauthenticated requests before JSON body parsing', async () => {
        const app = Fastify();
        app.all('/mcp', {onRequest: mcpAuthHook}, mcp);
        const res = await app.inject({
            method: 'POST',
            url: '/mcp',
            headers: {'content-type': 'application/json'},
            payload: '{not valid json',
        });
        expect(res.statusCode).toBe(401);
        expect((await app.inject({method: 'GET', url: '/mcp'})).statusCode).toBe(405);
    });
});

describe('NBP input validation', () => {
    it('rejects invalid currency codes and date spans over 10 years', async () => {
        await expect(loadNbpRates([{currency: '../EUR', date: '2026-01-10'}])).rejects.toThrow(/Invalid NBP currency/);
        await expect(loadNbpRates([{currency: 'eur', date: '2026-01-10'}])).rejects.toThrow(/Invalid NBP currency/);
        await expect(loadNbpRates([
            {currency: 'EUR', date: '2010-01-01'},
            {currency: 'EUR', date: '2026-01-01'},
        ])).rejects.toThrow(/exceeds 10 years/);
    });
});
