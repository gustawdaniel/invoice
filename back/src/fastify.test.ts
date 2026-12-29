import {gunzipSync} from 'node:zlib';
import {beforeAll, describe, expect, it, vi} from 'vitest';

const user = vi.hoisted(() => ({companyId: 'c1', companyIds: ['c2'], email: 'a@example.com', roles: ['admin'] as string[]}));
vi.mock('./config', () => ({config: {NODE_ENV: 'test', JWT_SECRET: 'only-for-this-test', ADMIN_EMAILS: [], SPACE_ENDPOINT: 'x.test', SPACE_REGION: 'x', SPACE_ACCESS_KEY: 'x', SPACE_SECRET_KEY: 'x'}}));
vi.mock('./db', () => ({prisma: {users: {findUnique: async () => user}}}));
vi.mock('./routes/index.route', () => ({default: async (server: any) => {
    server.get('/company', {config: {isPrivate: true}}, async (req: any) => req.companyId);
    server.get('/list', {config: {isPrivate: true}}, async () => Array(500).fill({name: 'Example'}));
    server.get('/admin', {config: {isPrivate: true, isAdmin: true}}, async () => 'ok');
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
