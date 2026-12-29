import fastify, {
    type FastifyInstance,
    type FastifyReply,
    type FastifyRequest,
} from "fastify";
import {config} from "./config";
import indexRoute from "./routes/index.route";
import compress from '@fastify/compress';
import cors from '@fastify/cors';
import fastifySensible from '@fastify/sensible';
import { FastifyRouteConfig } from 'fastify/types/route';

import { TokenPayload } from './types/auth';
import {verifyToken} from "./helpers/tokenize";
import {getErrorMessage} from "./helpers/getErrorMessage";
import {resolveCompanyId} from "./helpers/resolveCompanyId";
import {effectiveRoles} from "./helpers/roles";

declare module 'fastify' {
    interface FastifyRequest {
        user: TokenPayload | null;
        // company selected by the x-company-id header, defaults to user.companyId
        companyId: string;
        // false in test mode (x-mode: test header): test invoices only, KSeF DEMO instead of production
        livemode: boolean;
    }
}

function isPublic(config: FastifyRouteConfig): boolean {
    return (
        ('isPrivate' in config && !config.isPrivate) || !('isPrivate' in config)
    );
}

function isAdmin(config: FastifyRouteConfig): boolean {
    return Boolean(
        ('isAdmin' in config && config.isAdmin)
    );
}

export function getFastify(): FastifyInstance {
    const server = fastify({
        logger: config.NODE_ENV === 'development',
        bodyLimit: 100 * 1048576,
    });

    // lists are hundreds of kB of JSON, on a slow connection they took over ten seconds uncompressed
    server.register(compress, {encodings: ['gzip']});
    server.register(cors, {});
    server.register(fastifySensible);

    server.addHook(
        'onRequest',
        async (
            request: FastifyRequest<{ Headers: { authorization?: string } }>,
            reply: FastifyReply,
        ) => {
            // If the route is not private we ignore this hook
            if (isPublic(request.routeOptions.config)) {
                return;
            }

            const authHeader = request.headers.authorization;

            if (typeof authHeader !== 'string') {
                reply.unauthorized('No Authorization header');
                return;
            }

            const token: string = String(authHeader)
                .replace(/^Bearer\s+/, '')
                .trim();

            // If there is no header
            if (!token) {
                reply.unauthorized('Token is empty');
                return;
            }

            // Add the secret to the request object
            try {
                request.user = verifyToken(token);
            } catch (error) {
                return reply.unauthorized(getErrorMessage(error));
            }

            const requestedCompanyId = request.headers['x-company-id'];
            const access = await resolveCompanyId(
                request.user,
                typeof requestedCompanyId === 'string' ? requestedCompanyId : undefined,
            );
            if (!access) {
                return reply.forbidden('No access to this company');
            }
            if (isAdmin(request.routeOptions.config) && !effectiveRoles(access).includes('admin')) {
                return reply.forbidden('You are not an admin');
            }
            request.companyId = access.companyId;
            request.livemode = request.headers['x-mode'] !== 'test';
        },
    );

    server.register(indexRoute);

    return server;
}
