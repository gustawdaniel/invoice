import {prisma} from "../db";

export async function ownsInvoice(companyId: string, invoiceId: string): Promise<boolean> {
    return (await prisma.invoices.count({where: {id: invoiceId, companyId}})) > 0;
}

export async function ownsCosts(companyId: string, costIds: string[]): Promise<boolean> {
    const unique = [...new Set(costIds)];
    if (!unique.length) return true;
    return (await prisma.costs.count({where: {id: {in: unique}, companyId}})) === unique.length;
}

export async function ownsDocument(companyId: string, documentId: string): Promise<boolean> {
    return (await prisma.documents.count({where: {id: documentId, companyId}})) > 0;
}

export async function ownsDocuments(companyId: string, documentIds: string[]): Promise<boolean> {
    const unique = [...new Set(documentIds)];
    if (!unique.length) return true;
    return (await prisma.documents.count({where: {id: {in: unique}, companyId}})) === unique.length;
}
