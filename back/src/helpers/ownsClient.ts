import {prisma} from "../db";

// An invoice is returned with its client, so a client of another company must never be attached to it.
export async function ownsClient(companyId: string, clientId: string): Promise<boolean> {
    return await prisma.clients.count({where: {id: clientId, companyId}}) > 0;
}
