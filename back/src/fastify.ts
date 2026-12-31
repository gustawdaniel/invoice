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
import { ZodError } from 'zod';

import { TokenPayload } from './types/auth';
import {verifyToken} from "./helpers/tokenize";
import {getErrorMessage} from "./helpers/getErrorMessage";
import {resolveCompanyId} from "./helpers/resolveCompanyId";
import {effectiveRoles} from "./helpers/roles";
import type {findAgentKey} from "./services/agents/agentKeys";

declare module 'fastify' {
    interface FastifyRequest {
        user: TokenPayload | null;
        // company selected by the x-company-id header, defaults to user.companyId
        companyId: string;
        // false in test mode (x-mode: test header): test invoices only, KSeF DEMO instead of production
        livemode: boolean;
        // populated by mcpAuthHook on /mcp before body parsing
        agentKey?: NonNullable<Awaited<ReturnType<typeof findAgentKey>>>;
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
        bodyLimit: 2 * 1048576,
    });

    // lists are hundreds of kB of JSON, on a slow connection they took over ten seconds uncompressed
    server.register(compress, {encodings: ['gzip']});
    server.register(cors, {
        origin: config.NODE_ENV === 'production'
            ? ['https://openinvoice.in']
            : [/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/],
    });
    server.register(fastifySensible);

    server.addHook('onSend', async (_request, reply, payload) => {
        reply.header('X-Content-Type-Options', 'nosniff');
        return payload;
    });

    server.setErrorHandler((error, request, reply) => {
        if (error instanceof ZodError) {
            return reply.code(400).send({
                statusCode: 400,
                error: 'Bad Request',
                message: 'Invalid request data',
            });
        }
        const statusCode =
            typeof (error as { statusCode?: unknown }).statusCode === 'number' &&
            (error as { statusCode: number }).statusCode >= 400 &&
            (error as { statusCode: number }).statusCode < 600
                ? (error as { statusCode: number }).statusCode
                : 500;
        if (statusCode >= 500) {
            request.log.error(error);
            if (config.NODE_ENV === 'production') {
                return reply.code(statusCode).send({
                    statusCode,
                    error: 'Internal Server Error',
                    message: 'Internal server error',
                });
            }
        }
        return reply.code(statusCode).send({
            statusCode,
            error: (error as { name?: string }).name || 'Error',
            message: getErrorMessage(error),
        });
    });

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
                return reply.unauthorized('No Authorization header');
            }

            const token: string = String(authHeader)
                .replace(/^Bearer\s+/, '')
                .trim();

            // If there is no header
            if (!token) {
                return reply.unauthorized('Token is empty');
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
