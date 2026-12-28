import {prisma} from "../db";
import {TokenPayload} from "../types/auth";

// the selected company (x-company-id) if the user has it, otherwise their default company;
// the default is read from the database, the one in the token is stale after the user changes it
// the roles too: a token lives for a month, a role taken away must stop working at once
export async function resolveCompanyId(user: TokenPayload, requested?: string): Promise<{companyId: string, email: string, roles: string[]} | null> {
    const dbUser = await prisma.users.findUnique({
        where: {id: user.id},
        select: {companyId: true, companyIds: true, email: true, roles: true},
    });
    if (!dbUser) return null;
    const companyId = requested || dbUser.companyId;
    if (![dbUser.companyId, ...dbUser.companyIds].includes(companyId)) return null;
    return {companyId, email: dbUser.email, roles: dbUser.roles};
}
