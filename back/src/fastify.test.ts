import {gunzipSync} from 'node:zlib';
import jwt from 'jsonwebtoken';
import {beforeAll, describe, expect, it, vi} from 'vitest';
import {z} from 'zod';

const user = vi.hoisted(() => ({companyId: 'c1', companyIds: ['c2'], email: 'a@example.com', roles: ['admin'] as string[]}));
const cfg = vi.hoisted(() => ({NODE_ENV: 'test', JWT_SECRET: 'only-for-this-test', ADMIN_EMAILS: [], SPACE_ENDPOINT: 'x.test', SPACE_REGION: 'x', SPACE_ACCESS_KEY: 'x', SPACE_SECRET_KEY: 'x'}));
vi.mock('./config', () => ({config: cfg}));
vi.mock('./db', () => ({prisma: {users: {findUnique: async () => user}}}));
vi.mock('./routes/index.route', () => ({default: async (server: any) => {
    server.get('/company', {config: {isPrivate: true}}, async (req: any) => req.companyId);
    server.get('/list', {config: {isPrivate: true}}, async () => Array(500).fill({name: 'Example'}));
    server.get('/admin', {config: {isPrivate: true, isAdmin: true}}, async () => 'ok');
    server.post('/echo', {config: {isPrivate: false}}, async (req: any) => req.body);
    server.get('/zod-fail', {config: {isPrivate: false}}, async () => { z.object({a: z.string()}).parse({}); });
    server.get('/boom', {config: {isPrivate: false}}, async () => { throw new Error('secret prisma leak'); });
}}));

import {getFastify} from './fastify';
import {tokenizeUser} from './helpers/tokenize';

describe('access', () => {
    const app = getFastify();
    let authorization: string;
    beforeAll(() => { authorization = `Bearer ${tokenizeUser({id: 'u1', ...user} as any)}`; });
    const get = (url: string, headers = {}) => app.inject({url, headers: {authorization, ...headers}});

    it('opens only the companies of the user', async () => {
        expect((await get('/company')).body).toBe('c1');
        expect((await get('/company', {'x-company-id': 'c2'})).body).toBe('c2');
        expect((await get('/company', {'x-company-id': 'other'})).statusCode).toBe(403);
        expect((await app.inject({url: '/company'})).statusCode).toBe(401);
        expect((await app.inject({url: '/company', headers: {authorization: 'Bearer   '}})).statusCode).toBe(401);
    });

    it('rejects JWTs with wrong issuer', async () => {
        const bad = jwt.sign({sub: 'u1', email: 'a@example.com', iss: 'evil.example', roles: [], companyId: 'c1'}, cfg.JWT_SECRET, {algorithm: 'HS256'});
        expect((await app.inject({url: '/company', headers: {authorization: `Bearer ${bad}`}})).statusCode).toBe(401);
    });

    it('sets nosniff header and enforces CORS origins', async () => {
        const ok = await get('/company', {origin: 'http://localhost:5173'});
        expect(ok.headers['x-content-type-options']).toBe('nosniff');
        expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:5173');

        const blocked = await get('/company', {origin: 'https://evil.example'});
        expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('enforces 2 MB global bodyLimit and sanitizes errors in production', async () => {
        const big = await app.inject({
            method: 'POST',
            url: '/echo',
            headers: {'content-type': 'application/json'},
            payload: JSON.stringify({x: 'a'.repeat(2 * 1048576 + 100)}),
        });
        expect(big.statusCode).toBe(413);

        const zodRes = await app.inject({url: '/zod-fail'});
        expect(zodRes.statusCode).toBe(400);

        cfg.NODE_ENV = 'production';
        try {
            const boom = await app.inject({url: '/boom'});
            expect(boom.statusCode).toBe(500);
            expect(boom.json().message).toBe('Internal server error');
            expect(boom.body).not.toContain('secret prisma leak');
        } finally {
            cfg.NODE_ENV = 'test';
        }
    });

    it('compresses long lists for clients that accept it', async () => {
        const packed = await get('/list', {'accept-encoding': 'gzip, br'});
        expect(packed.headers['content-encoding']).toBe('gzip');
        expect(JSON.parse(gunzipSync(packed.rawPayload).toString())).toHaveLength(500);
        const plain = await get('/list');
        expect(plain.headers['content-encoding']).toBeUndefined();
        expect(plain.json()).toHaveLength(500);
    });

    it('an admin role taken away stops working although the token still names it', async () => {
        expect((await get('/admin')).statusCode).toBe(200);
        user.roles = [];
        expect((await get('/admin')).statusCode).toBe(403);
    });
});
