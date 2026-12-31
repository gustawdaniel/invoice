import {McpServer} from "@modelcontextprotocol/sdk/server/mcp.js";
import {agentUpdate} from "../books/merge";
import {COST_CATEGORIES, TRANSACTION_KINDS} from "../books/kinds";
import {FILING_KINDS, FILING_STATUSES} from "../books/filings";
import type {companies, users} from "@prisma/client";
import dayjs from "dayjs";
import {z} from "zod/v4";
import {prisma} from "../../db";
import {getCurrency} from "../../helpers/getCurrency";
import {getLanguage} from "../../helpers/getLanguage";
import {getPaymentForm} from "../../helpers/getPaymentForm";
import {getUnit} from "../../helpers/getUnit";
import {getVatRate} from "../../helpers/getVatRate";
import {publicCompany} from "../../helpers/publicCompany";
import {buildFa3} from "../ksef/buildFa3";
import {sendStoredInvoice} from "../ksef/sendStoredInvoice";
import {optionalFields} from "./optionalFields";
import {lookupNip} from "../mf/whiteList";
import {randomUUID} from "node:crypto";
import {deleteObject, getObject, putPrivateObject} from "../s3";
import {statementXml} from "../books/statementXml";
import {booksOfYear, statement as bookStatement} from "../books/ledger";
import {companyBooks, companyLedger} from "../books/companyLedger";
import {companyJpk} from "../books/companyJpk";
import {ACCOUNTS} from "../books/accounts";
import {DOCUMENT_KINDS, DOCUMENT_MAX_BYTES, DOCUMENT_MIME} from "../documents/kinds";
import {ownsCosts, ownsDocument, ownsDocuments, ownsInvoice} from "../../helpers/ownsCompanyRecords";

// What an agent (MCP client with an agent key) may do on behalf of its user. Agents prepare data; anything that
// reaches production KSeF is only a request, the human sends it from the app. Agents cannot connect or disconnect
// KSeF, change the KSeF mode, delete anything or manage keys.

export interface AgentContext {
    user: users;
    keyName: string;
}

const VAT_RATES = {
    '23%': 0.23, '19%': 0.19, '18%': 0.18, '8%': 0.08, '5%': 0.05, '0%': 0,
    'zw.': 0, 'exempt.': 0, 'np.': 0, 'np. EU': 0, '0% WDT': 0, '0% Exp.': 0, 'o.o.': 0,
} as const;
const VAT_NAMES = Object.keys(VAT_RATES) as [keyof typeof VAT_RATES, ...(keyof typeof VAT_RATES)[]];
const UNITS = ['piece', 'service', 'hour', 'pack.', 'box', 'palette', 't.', 'kg', 'm2', 'm3', 'km', 'mb', 'l', 'mh.'] as const;
const PAYMENT_FORMS = ['cash', 'prepaid', '14d', '7d', 'card', 'delivery', 'check', 'dotpay', 'paypal', 'payu', 'other'] as const;
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const HTTP_URL = z.string().url()
    .refine((value) => /^https?:\/\//i.test(value), 'Use an http(s) link')
    .or(z.literal(''));

const itemShape = z.object({
    name: z.string().min(1),
    quantity: z.number().positive(),
    unit: z.enum(UNITS).default('service'),
    price_net: z.number().describe('Net unit price'),
    vat: z.enum(VAT_NAMES).describe('VAT rate; "zw." for VAT exempt (needs vat_exemption_basis on the company)'),
});

const invoiceFields = {
    client_id: z.string().describe('Id from list_clients or create_client'),
    number: z.string().min(1).describe('Invoice number, e.g. 0002/10/2026; check list_invoices for the last one'),
    issue_date: DATE,
    sale_date: DATE.optional().describe('Defaults to issue_date'),
    deadline_date: DATE.optional().describe('Payment deadline, defaults to issue_date + 14 days'),
    issue_place: z.string().default('').describe('Defaults to the company default'),
    currency: z.enum(['PLN', 'EUR', 'USD', 'GBP']).default('PLN'),
    lang: z.enum(['pl', 'en']).default('pl'),
    payment_form: z.enum(PAYMENT_FORMS).default('14d'),
    items: z.array(itemShape).min(1),
    issuer_name: z.string().optional().describe('Defaults to the company default, then the name of the user'),
    bank_account_number: z.string().default('').describe('Defaults to the company default'),
    public_note: z.string().default('').describe('Printed on the invoice, defaults to the company default'),
    private_note: z.string().default('').describe('Visible only in the app'),
};

function json(data: unknown) {
    return {content: [{type: 'text' as const, text: JSON.stringify(data, null, 2)}]};
}

function companyIdsOf(user: users): string[] {
    return [user.companyId, ...user.companyIds];
}

async function requireCompany(ctx: AgentContext, companyId: string): Promise<companies> {
    if (!companyIdsOf(ctx.user).includes(companyId)) throw new Error('No access to this company');
    const company = await prisma.companies.findUnique({where: {id: companyId}});
    if (!company) throw new Error('Company not found');
    return company;
}

async function requireDraft(companyId: string, invoiceId: string) {
    const invoice = await prisma.invoices.findFirst({
        where: {id: invoiceId, companyId},
        include: {company: true, client: true},
    });
    if (!invoice) throw new Error('Invoice not found');
    if (invoice.ksefNumber) throw new Error(`Invoice is already in KSeF as ${invoice.ksefNumber}, it cannot be changed`);
    return invoice;
}

// the stored XML is large and only useful to humans, agents get the rest
function agentInvoice<T extends { ksefXml?: string | null }>({ksefXml, ...invoice}: T) {
    return invoice;
}

type AgentDocument = {
    id: string;
    title: string;
    kind: string;
    url: string;
    storageKey: string;
    fileName: string;
    mimeType: string;
    size: number;
    note: string;
    createdAt: Date;
    updatedAt: Date;
};

function agentDocument({storageKey, ...document}: AgentDocument) {
    return {...document, has_file: Boolean(storageKey)};
}

function safeDocumentName(name: string): string {
    return (name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'document');
}

function items(input: z.infer<typeof itemShape>[]) {
    return input.map(item => ({
        name: item.name,
        quantity: item.quantity,
        priceNet: item.price_net,
        unit: getUnit(item.unit),
        vat: {name: getVatRate(item.vat), value: VAT_RATES[item.vat]},
    }));
}

export function createMcpServer(ctx: AgentContext): McpServer {
    const server = new McpServer(
        {name: 'openinvoice', version: '1.0.0'},
        {
            instructions: 'Drafts invoices in openinvoice.in for the companies of the user who created the agent key. '
                + 'Like Stripe, every invoice is either live or in test mode (test_mode: true). Test mode invoices can '
                + 'be sent to KSeF DEMO (no legal effect) with send_to_ksef_demo, use them to check an invoice. Live '
                + 'invoices are only sent to production KSeF after a human approves them: call request_ksef_send and '
                + 'tell the user to approve it in the app. Never claim an invoice was sent to KSeF unless it has a '
                + 'ksefNumber.',
        },
    );

    server.registerTool('list_companies', {
        description: 'Companies the user can issue invoices for; isDefault: the one the user works in by default, '
            + 'ksefConnected: production KSeF, ksefDemoConnected: KSeF DEMO for test mode',
        annotations: {readOnlyHint: true},
    }, async () => {
        const companies = await prisma.companies.findMany({
            where: {id: {in: companyIdsOf(ctx.user)}},
            orderBy: {createdAt: 'asc'},
        });
        return json(companies.map(company => {
            const {logo, signature, ...rest} = publicCompany(company);
            return {...rest, isDefault: company.id === ctx.user.companyId};
        }));
    });

    server.registerTool('create_company', {
        description: 'Create a company for the user. Polish (PL) companies can later be connected to KSeF by the user '
            + 'in the app; agents cannot connect KSeF.',
        inputSchema: {
            name: z.string().min(1),
            country: z.enum(['PL', 'GE', 'GB']).describe('PL: Polish invoices and KSeF; GE: Georgian, no KSeF; GB: UK, plain invoices, no KSeF'),
            tin: z.string().default('').describe('NIP for Polish companies (lookup_nip fills name and address)'),
            address: z.string().default(''),
            vat_exemption_basis: z.string().default('')
                .describe('For non-VAT payers, e.g. "Art. 113 ust. 1 ustawy o VAT"'),
        },
    }, async ({name, country, tin, address, vat_exemption_basis}) => {
        const company = await prisma.companies.create({
            data: {name, country, tin, address, vatExemptionBasis: vat_exemption_basis},
        });
        await prisma.users.update({where: {id: ctx.user.id}, data: {companyIds: {push: company.id}}});
        ctx.user.companyIds.push(company.id);
        return json(publicCompany(company));
    });

    server.registerTool('update_company', {
        description: 'Update company details. The NIP of a company connected to KSeF can only be changed by a human.',
        inputSchema: {
            company_id: z.string(),
            name: z.string().min(1).optional(),
            tin: z.string().optional(),
            address: z.string().optional(),
            status: z.enum(['active', 'suspended', 'closed', 'dissolved', 'sold']).optional()
                .describe('suspended: no activity for now; closed, dissolved (struck off) and sold companies stay as an archive'),
            info: z.string().optional().describe('Extra lines printed under the company, e.g. bank details'),
            vat_exemption_basis: z.string().optional(),
            vat_active_to: z.string().optional()
                .describe('Last day the company deducted VAT as an active taxpayer (YYYY-MM-DD), "" while still active'),
            krs: z.string().optional(),
            regon: z.string().optional(),
            e_delivery_address: z.string().optional().describe('Address for e-Delivery (e-Doręczenia), e.g. AE:PL-12345-67890-ABCDE-12'),
            default_issue_place: z.string().optional().describe('Prefilled on new invoices'),
            default_issuer_name: z.string().optional().describe('Prefilled on new invoices'),
            default_bank_account_number: z.string().optional().describe('Prefilled on new invoices'),
            default_public_note: z.string().optional().describe('Prefilled on new invoices, e.g. a note about VAT'),
        },
    }, async ({company_id, vat_exemption_basis, vat_active_to, e_delivery_address, default_issue_place, default_issuer_name,
                  default_bank_account_number, default_public_note, ...fields}) => {
        const company = await requireCompany(ctx, company_id);
        if (fields.tin !== undefined && fields.tin !== company.tin && (company.ksefTokenEnc || company.ksefDemoTokenEnc)) {
            throw new Error('This company is connected to KSeF, ask the user to change the NIP in the app');
        }
        const updated = await prisma.companies.update({
            where: {id: company.id},
            data: {
                ...fields,
                vatExemptionBasis: vat_exemption_basis,
                vatActiveTo: vat_active_to,
                eDeliveryAddress: e_delivery_address?.trim(),
                defaultIssuePlace: default_issue_place,
                defaultIssuerName: default_issuer_name,
                defaultBankAccountNumber: default_bank_account_number,
                defaultPublicNote: default_public_note,
            },
        });
        return json(publicCompany(updated));
    });

    server.registerTool('lookup_nip', {
        description: 'Name, address and VAT status of a Polish taxpayer from the MF White List',
        inputSchema: {nip: z.string()},
        annotations: {readOnlyHint: true, openWorldHint: true},
    }, async ({nip}) => json(await lookupNip(nip)));

    server.registerTool('list_clients', {
        description: 'Clients (buyers) of a company',
        inputSchema: {company_id: z.string()},
        annotations: {readOnlyHint: true},
    }, async ({company_id}) => {
        await requireCompany(ctx, company_id);
        return json(await prisma.clients.findMany({where: {companyId: company_id}}));
    });

    server.registerTool('create_client', {
        description: 'Add a client (buyer) to a company',
        inputSchema: {
            company_id: z.string(),
            name: z.string().min(1),
            street: z.string(),
            post: z.string().describe('Postal code'),
            city: z.string(),
            tin: z.string().describe('Tax id of the buyer, NIP for Polish companies'),
            tin_name: z.string().default('NIP'),
            country: z.string().default('Poland'),
            email: z.union([z.string().email(), z.literal('')]).default('').describe('Where invoices are e-mailed'),
        },
    }, async ({company_id, tin_name, ...client}) => {
        await requireCompany(ctx, company_id);
        return json(await prisma.clients.create({data: {...client, tinName: tin_name, companyId: company_id}}));
    });

    server.registerTool('update_client', {
        description: 'Change the name, address, tax id or e-mail of a client, e.g. after a move. Invoices already in KSeF keep the XML they were sent with.',
        inputSchema: {
            company_id: z.string(),
            client_id: z.string(),
            name: z.string().min(1).optional(),
            street: z.string().optional(),
            post: z.string().optional(),
            city: z.string().optional(),
            tin: z.string().optional(),
            tin_name: z.string().optional(),
            country: z.string().optional(),
            email: z.union([z.string().email(), z.literal('')]).optional().describe('Where invoices are e-mailed'),
        },
    }, async ({company_id, client_id, tin_name, ...client}) => {
        await requireCompany(ctx, company_id);
        return json(await prisma.clients.update({
            where: {id: client_id, companyId: company_id},
            data: {...client, ...(tin_name === undefined ? {} : {tinName: tin_name})},
        }));
    });

    server.registerTool('list_invoices', {
        description: 'Live or test mode invoices of a company, newest first. Invoices without ksefNumber are drafts '
            + 'that can be edited. Live and test mode have separate numbering.',
        inputSchema: {
            company_id: z.string(),
            test_mode: z.boolean().default(false),
            limit: z.number().int().min(1).max(200).default(20),
        },
        annotations: {readOnlyHint: true},
    }, async ({company_id, test_mode, limit}) => {
        await requireCompany(ctx, company_id);
        const invoices = await prisma.invoices.findMany({
            where: {companyId: company_id, livemode: !test_mode},
            include: {client: true},
            orderBy: {id: 'desc'},
            take: limit,
        });
        return json(invoices.map(agentInvoice));
    });

    server.registerTool('get_invoice', {
        description: 'One invoice with its client and KSeF status',
        inputSchema: {company_id: z.string(), invoice_id: z.string()},
        annotations: {readOnlyHint: true},
    }, async ({company_id, invoice_id}) => {
        await requireCompany(ctx, company_id);
        const invoice = await prisma.invoices.findFirst({
            where: {id: invoice_id, companyId: company_id},
            include: {client: true},
        });
        if (!invoice) throw new Error('Invoice not found');
        return json(agentInvoice(invoice));
    });

    server.registerTool('record_payment', {
        description: 'Record what the client paid, also on invoices already in KSeF. withholding_tax: the part a '
            + 'foreign client withheld for its tax office; paid + withholding_tax covering the gross amount settles it.',
        inputSchema: {
            company_id: z.string(),
            invoice_id: z.string(),
            paid: z.number().min(0).describe('Total received, in the invoice currency'),
            payment_date: DATE.optional(),
            withholding_tax: z.number().min(0).optional(),
        },
    }, async ({company_id, invoice_id, paid, payment_date, withholding_tax}) => {
        await requireCompany(ctx, company_id);
        const invoice = await prisma.invoices.findFirst({where: {id: invoice_id, companyId: company_id}});
        if (!invoice) throw new Error('Invoice not found');
        const updated = await prisma.invoices.update({
            where: {id: invoice.id},
            data: {paid, paymentDate: payment_date, withholdingTax: withholding_tax},
            include: {client: true},
        });
        return json(agentInvoice(updated));
    });

    // ---- bookkeeping: the agent keeps the books with the human ----
    // A record the human confirmed stays as it is unless the human asks the agent to change it (override_confirmed),
    // so loaders that run again never undo a decision. confirmed: the human decided, in the app or in the chat.

    const AGENT_STATUS = z.enum(['auto', 'review', 'confirmed'])
        .describe('auto: sure; review: the human should decide; confirmed: the human decided (in the app or told you in the chat)');
    const OVERRIDE = z.boolean().default(false)
        .describe('Also change records the human confirmed. Only when the human asked for this change.');

    server.registerTool('upsert_bank_transactions', {
        description: 'Add bank operations of a company (idempotent by external_id). A classification the human '
            + 'confirmed is kept unless override_confirmed. kinds: ' + TRANSACTION_KINDS.join(', '),
        inputSchema: {
            company_id: z.string(),
            transactions: z.array(z.object({
                external_id: z.string().min(1).describe('Stable id, e.g. a hash of account, date, amount, text and position'),
                bank: z.string(),
                account: z.string(),
                date: DATE,
                amount: z.number().describe('Positive in, negative out'),
                currency: z.string().default('PLN'),
                description: z.string(),
                bank_category: z.string().default(''),
                kind: z.enum(TRANSACTION_KINDS).optional(),
                status: AGENT_STATUS.optional(),
                invoice_id: z.string().optional(),
                cost_ids: z.array(z.string()).optional().describe('Cost documents this operation pays (one transfer can pay several)'),
                note: z.string().optional(),
            })).min(1).max(500),
            override_confirmed: OVERRIDE,
        },
    }, async ({company_id, transactions, override_confirmed}) => {
        await requireCompany(ctx, company_id);
        let created = 0, updated = 0, kept = 0;
        for (const t of transactions) {
            if (t.invoice_id && !(await ownsInvoice(company_id, t.invoice_id))) {
                throw new Error(`${t.external_id}: invoice ${t.invoice_id} is not in this company`);
            }
            if (t.cost_ids?.length && !(await ownsCosts(company_id, t.cost_ids))) {
                throw new Error(`${t.external_id}: a cost is not in this company`);
            }
            const key = {companyId_externalId: {companyId: company_id, externalId: t.external_id}};
            const current = await prisma.bankTransactions.findUnique({where: key, select: {status: true}});
            const facts = {bank: t.bank, account: t.account, date: t.date, amount: t.amount, currency: t.currency,
                description: t.description, bankCategory: t.bank_category};
            const data = agentUpdate(current, facts,
                {kind: t.kind, status: t.status, invoiceId: t.invoice_id, costIds: t.cost_ids, note: t.note}, override_confirmed);
            if (current) {
                await prisma.bankTransactions.update({where: key, data});
                if (current.status === 'confirmed' && !override_confirmed) kept++; else updated++;
            } else {
                await prisma.bankTransactions.create({data: {...data, companyId: company_id, externalId: t.external_id}});
                created++;
            }
        }
        return json({created, updated, keptHumanDecisions: kept});
    });

    server.registerTool('list_bank_transactions', {
        description: 'Bank operations of a company, newest first, with their classification',
        inputSchema: {
            company_id: z.string(),
            status: z.enum(['auto', 'confirmed', 'review']).optional(),
            kind: z.enum(TRANSACTION_KINDS).optional(),
            from: DATE.optional(),
            to: DATE.optional(),
            limit: z.number().int().min(1).max(2000).default(500),
        },
        annotations: {readOnlyHint: true},
    }, async ({company_id, status, kind, from, to, limit}) => {
        await requireCompany(ctx, company_id);
        return json(await prisma.bankTransactions.findMany({
            where: {companyId: company_id, status, kind, date: {gte: from, lte: to}},
            orderBy: [{date: 'desc'}, {externalId: 'asc'}],
            take: limit,
        }));
    });

    server.registerTool('classify_bank_transactions', {
        description: 'Set what bank operations were. Operations the human confirmed are skipped unless override_confirmed. kinds: '
            + TRANSACTION_KINDS.join(', '),
        inputSchema: {
            company_id: z.string(),
            items: z.array(z.object({
                id: z.string(),
                kind: z.enum(TRANSACTION_KINDS),
                status: AGENT_STATUS,
                invoice_id: z.string().nullable().optional(),
                cost_ids: z.array(z.string()).optional()
                    .describe('Cost documents this operation pays: one transfer can pay several, a document paid in parts is listed on each part'),
                note: z.string().optional(),
            })).min(1).max(500),
            override_confirmed: OVERRIDE,
        },
    }, async ({company_id, items, override_confirmed}) => {
        await requireCompany(ctx, company_id);
        let changed = 0, kept = 0;
        for (const item of items) {
            const current = await prisma.bankTransactions.findFirst({where: {id: item.id, companyId: company_id}});
            if (!current) throw new Error(`Transaction ${item.id} not found in this company`);
            if (current.status === 'confirmed' && !override_confirmed) { kept++; continue; }
            if (item.invoice_id && !(await ownsInvoice(company_id, item.invoice_id))) {
                throw new Error(`Transaction ${item.id}: invoice ${item.invoice_id} is not in this company`);
            }
            if (item.cost_ids?.length && !(await ownsCosts(company_id, item.cost_ids))) {
                throw new Error(`Transaction ${item.id}: a cost is not in this company`);
            }
            await prisma.bankTransactions.update({
                where: {id: current.id},
                data: {kind: item.kind, status: item.status, invoiceId: item.invoice_id, costIds: item.cost_ids, note: item.note},
            });
            changed++;
        }
        return json({changed, keptHumanDecisions: kept});
    });

    server.registerTool('upsert_costs', {
        description: 'Add purchase documents (invoices, bills, receipts) of a company, idempotent by external_id. '
            + 'A cost the human confirmed keeps its classification unless override_confirmed. categories: ' + COST_CATEGORIES.join(', '),
        inputSchema: {
            company_id: z.string(),
            costs: z.array(z.object({
                external_id: z.string().min(1).describe('Stable id, e.g. a hash of the source file'),
                supplier_name: z.string().min(1),
                supplier_tin: z.string().default(''),
                supplier_country: z.string().default('PL'),
                number: z.string().default(''),
                issue_date: DATE,
                sale_date: DATE.optional(),
                currency: z.string().default('PLN'),
                net: z.number(),
                vat: z.number().default(0),
                gross: z.number(),
                category: z.enum(COST_CATEGORIES).optional(),
                reverse_charge: z.boolean().optional().describe('A service bought from abroad (import of services)'),
                vat_period: z.string().regex(/^(\d{4}-\d{2}|none)$/).optional().describe('Month (YYYY-MM) the document is in '
                    + 'the VAT register (JPK_V7M) when not the month of its issue date (or, for an import of services, of its sale '
                    + 'date), e.g. the month the invoice came in; "none" = not in the register'),
                file: z.string().default(''),
                document_id: z.string().optional().describe('Company document holding the original (create_document returns its id)'),
                status: AGENT_STATUS.optional(),
                note: z.string().optional(),
            })).min(1).max(200),
            override_confirmed: OVERRIDE,
        },
    }, async ({company_id, costs, override_confirmed}) => {
        await requireCompany(ctx, company_id);
        const ids: Record<string, string> = {};
        for (const c of costs) {
            if (c.document_id && !(await ownsDocument(company_id, c.document_id))) {
                throw new Error(`${c.external_id}: document ${c.document_id} is not in this company`);
            }
            const key = {companyId_externalId: {companyId: company_id, externalId: c.external_id}};
            const current = await prisma.costs.findUnique({where: key, select: {status: true}});
            const facts = {supplierName: c.supplier_name, supplierTin: c.supplier_tin, supplierCountry: c.supplier_country,
                number: c.number, issueDate: c.issue_date, saleDate: c.sale_date, currency: c.currency, net: c.net,
                vat: c.vat, gross: c.gross, file: c.file, ...(c.document_id ? {documentId: c.document_id} : {}),
                ...(c.vat_period !== undefined ? {vatPeriod: c.vat_period} : {})};
            const data = agentUpdate(current, facts,
                {category: c.category, reverseCharge: c.reverse_charge, status: c.status, note: c.note}, override_confirmed);
            const saved = current
                ? await prisma.costs.update({where: key, data})
                : await prisma.costs.create({data: {...data, companyId: company_id, externalId: c.external_id}});
            ids[c.external_id] = saved.id;
        }
        return json({saved: Object.keys(ids).length, ids});
    });

    server.registerTool('list_costs', {
        description: 'Purchase documents of a company, newest first',
        inputSchema: {company_id: z.string(), from: DATE.optional(), to: DATE.optional(), limit: z.number().int().min(1).max(2000).default(500)},
        annotations: {readOnlyHint: true},
    }, async ({company_id, from, to, limit}) => {
        await requireCompany(ctx, company_id);
        return json(await prisma.costs.findMany({
            where: {companyId: company_id, issueDate: {gte: from, lte: to}},
            orderBy: [{issueDate: 'desc'}, {externalId: 'asc'}],
            take: limit,
        }));
    });

    server.registerTool('delete_costs', {
        description: 'Remove purchase documents an agent added by mistake (e.g. a sales e-mail read as a cost), by '
            + 'external_id. A cost the human confirmed (unless override_confirmed) or a bank operation is linked to is kept and reported.',
        inputSchema: {
            company_id: z.string(),
            external_ids: z.array(z.string().min(1)).min(1).max(500),
            override_confirmed: OVERRIDE,
        },
        annotations: {destructiveHint: true},
    }, async ({company_id, external_ids, override_confirmed}) => {
        await requireCompany(ctx, company_id);
        const deleted: string[] = [];
        const kept: Record<string, string> = {};
        for (const externalId of external_ids) {
            const cost = await prisma.costs.findUnique({where: {companyId_externalId: {companyId: company_id, externalId}}});
            if (!cost) { kept[externalId] = 'not found'; continue; }
            if (cost.status === 'confirmed' && !override_confirmed) { kept[externalId] = 'confirmed by a human'; continue; }
            if (await prisma.bankTransactions.count({where: {companyId: company_id, costIds: {has: cost.id}}})) {
                kept[externalId] = 'linked to a bank operation';
                continue;
            }
            await prisma.costs.delete({where: {id: cost.id}});
            deleted.push(externalId);
        }
        return json({deleted: deleted.length, kept});
    });

    server.registerTool('upsert_filings', {
        description: 'Record what the company owes the authorities (tax returns, JPK, financial statements, registrations) '
            + 'and their state, one per kind and period (idempotent). kinds: ' + FILING_KINDS.join(', ')
            + '; statuses: ' + FILING_STATUSES.join(', '),
        inputSchema: {
            company_id: z.string(),
            filings: z.array(z.object({
                kind: z.enum(FILING_KINDS),
                period: z.string().default('').describe('"2025" for a year, "2025-09" for a month, "" for none'),
                authority: z.enum(['US', 'KRS', 'ZUS', 'other']).default('US'),
                due_date: DATE.optional(),
                status: z.enum(FILING_STATUSES),
                filed_at: DATE.optional(),
                reference: z.string().optional().describe('UPO number or another proof'),
                amount: z.number().optional().describe('Tax to pay, PLN'),
                note: z.string().optional(),
                document_ids: z.array(z.string()).optional()
                    .describe('Company documents that prove it (the file sent, the UPO); replaces the list'),
            })).min(1).max(200),
        },
    }, async ({company_id, filings}) => {
        await requireCompany(ctx, company_id);
        for (const f of filings) {
            const externalId = `${f.kind}:${f.period}`;
            const data = {kind: f.kind, period: f.period, authority: f.authority, dueDate: f.due_date, status: f.status,
                filedAt: f.filed_at, reference: f.reference, amount: f.amount, note: f.note, documentIds: f.document_ids};
            if (f.document_ids?.length && !(await ownsDocuments(company_id, f.document_ids))) {
                throw new Error(`${externalId}: a document is not in this company`);
            }
            await prisma.filings.upsert({
                where: {companyId_externalId: {companyId: company_id, externalId}},
                create: {...data, companyId: company_id, externalId},
                update: data,
            });
        }
        return json({saved: filings.length});
    });

    server.registerTool('list_filings', {
        description: 'Tax returns, JPK files, financial statements and registrations of a company with their state',
        inputSchema: {company_id: z.string()},
        annotations: {readOnlyHint: true},
    }, async ({company_id}) => {
        await requireCompany(ctx, company_id);
        return json(await prisma.filings.findMany({where: {companyId: company_id}, orderBy: [{dueDate: 'asc'}, {externalId: 'asc'}]}));
    });

    const LINE = z.object({
        account: z.string().min(3).describe('Account, e.g. 130-1652, 201, 240-WSP, 403 (see get_books for the chart)'),
        debit: z.number().min(0).default(0),
        credit: z.number().min(0).default(0),
        ref: z.string().optional().describe('Document a settlement line belongs to: "cost:<id>" or "invoice:<id>"'),
    });

    server.registerTool('upsert_journal_entries', {
        description: 'Add hand-made entries to the general ledger (idempotent by external_id): the opening balance '
            + '(kind "opening", the books start on its date), offsets, payroll, write-offs, income tax. The journal of '
            + 'books kept elsewhere before the opening (e.g. a former accounting office, from its JPK_KR) goes in entry by '
            + 'entry as kind "archive" (its opening balance "archive-opening"): it makes only the years before the opening. Bank operations, '
            + 'costs and invoices are booked automatically, do not book them again. Each entry must balance. '
            + 'An entry the human confirmed is not changed unless override_confirmed.',
        inputSchema: {
            company_id: z.string(),
            entries: z.array(z.object({
                external_id: z.string().min(1),
                date: DATE,
                kind: z.enum(['opening', 'entry', 'archive-opening', 'archive']).default('entry'),
                description: z.string().min(1),
                lines: z.array(LINE).min(2).max(500),
                document_id: z.string().optional(),
                status: AGENT_STATUS.optional(),
                note: z.string().optional(),
            })).min(1).max(200),
            override_confirmed: OVERRIDE,
        },
    }, async ({company_id, entries, override_confirmed}) => {
        await requireCompany(ctx, company_id);
        let saved = 0, kept = 0;
        for (const e of entries) {
            const balance = Math.round(e.lines.reduce((s, l) => s + l.debit - l.credit, 0) * 100) / 100;
            if (balance) throw new Error(`${e.external_id}: debit and credit differ by ${balance}`);
            const key = {companyId_externalId: {companyId: company_id, externalId: e.external_id}};
            const current = await prisma.journalEntries.findUnique({where: key, select: {status: true}});
            if (current?.status === 'confirmed' && !override_confirmed) { kept++; continue; }
            if (e.document_id && !(await ownsDocument(company_id, e.document_id))) {
                throw new Error(`${e.external_id}: document ${e.document_id} is not in this company`);
            }
            const data = {date: e.date, kind: e.kind, description: e.description,
                lines: e.lines.map((l) => ({account: l.account, debit: l.debit, credit: l.credit, ref: l.ref ?? null})),
                documentId: e.document_id, status: e.status ?? 'auto', note: e.note ?? ''};
            if (current) await prisma.journalEntries.update({where: key, data});
            else await prisma.journalEntries.create({data: {...data, companyId: company_id, externalId: e.external_id}});
            saved++;
        }
        return json({saved, keptHumanDecisions: kept});
    });

    server.registerTool('list_journal_entries', {
        description: 'Hand-made entries of the general ledger',
        inputSchema: {company_id: z.string(), from: DATE.optional(), to: DATE.optional()},
        annotations: {readOnlyHint: true},
    }, async ({company_id, from, to}) => {
        await requireCompany(ctx, company_id);
        return json(await prisma.journalEntries.findMany({
            where: {companyId: company_id, date: {gte: from, lte: to}}, orderBy: [{date: 'asc'}, {externalId: 'asc'}],
        }));
    });

    server.registerTool('delete_journal_entries', {
        description: 'Remove hand-made entries an agent added by mistake, by external_id. Confirmed entries are kept unless override_confirmed.',
        inputSchema: {company_id: z.string(), external_ids: z.array(z.string().min(1)).min(1).max(200), override_confirmed: OVERRIDE},
        annotations: {destructiveHint: true},
    }, async ({company_id, external_ids, override_confirmed}) => {
        await requireCompany(ctx, company_id);
        const removed = await prisma.journalEntries.deleteMany({
            where: {companyId: company_id, externalId: {in: external_ids}, ...(override_confirmed ? {} : {status: {not: 'confirmed'}})},
        });
        return json({deleted: removed.count});
    });

    server.registerTool('get_books', {
        description: 'The books of a year computed from bank operations, costs, invoices and journal entries: trial '
            + 'balance (zestawienie obrotów i sald), balance sheet and profit and loss in the lines of the MF schema '
            + '(JednostkaInna), checks and warnings. With account: the postings of that account (account card).',
        inputSchema: {
            company_id: z.string(),
            year: z.number().int().min(2000).max(2100),
            account: z.string().optional().describe('Account or prefix, e.g. 240-WSP or 201'),
        },
        annotations: {readOnlyHint: true},
    }, async ({company_id, year, account}) => {
        await requireCompany(ctx, company_id);
        if (!account) return json({...await companyBooks(company_id, year), chart: ACCOUNTS});
        const {postings} = await companyLedger(company_id);
        const card = booksOfYear(postings, year)
            .flatMap((p) => p.lines.filter((l) => l.account === account || l.account.startsWith(`${account}-`))
                .map((l) => ({date: p.date, source: p.source, description: p.description, ...l})));
        return json(card);
    });

    const STATEMENT_LINES = z.record(z.string(), z.number());

    server.registerTool('build_financial_statement', {
        description: 'Build the annual financial statement XML for KRS (MF structure JednostkaInnaWZlotych) from the books '
            + 'of the year (see get_books): balance sheet, profit and loss, introduction, and the additional information '
            + 'as a PDF company document. Saved as a private company document for the human to check, sign and file; '
            + 'nothing is sent anywhere. previous: the figures of the year before when the books start this year.',
        inputSchema: {
            company_id: z.string(),
            year: z.number().int().min(2000).max(2100),
            prepared_on: DATE,
            header: z.object({
                name: z.string(),
                seat: z.object({wojewodztwo: z.string(), powiat: z.string(), gmina: z.string(), miejscowosc: z.string()}),
                address: z.object({wojewodztwo: z.string(), powiat: z.string(), gmina: z.string(), ulica: z.string().optional(),
                    nr_domu: z.string(), nr_lokalu: z.string().optional(), miejscowosc: z.string(), kod_pocztowy: z.string(), poczta: z.string()}),
                pkd: z.string().describe('Main PKD, e.g. 6201Z'),
                nip: z.string(),
                krs: z.string().optional(),
            }),
            going_concern: z.object({assumed: z.boolean(), no_threats: z.boolean(), threats: z.string().optional()}),
            policies: z.object({A: z.array(z.string().min(1)).min(1), B: z.string().min(1), C: z.string().min(1), D: z.string().optional()})
                .describe('P_7: A accounting policies (one or more texts), B how the result is set, C how the statement is made, D other'),
            previous: z.object({bilans: STATEMENT_LINES, rzis: STATEMENT_LINES}).optional(),
            additional_info_document_id: z.string().describe('Company document with the additional information (PDF)'),
            additional_info_description: z.string().default('Informacja dodatkowa'),
            return_xml: z.boolean().default(false),
        },
    }, async (args) => {
        const company = await requireCompany(ctx, args.company_id);
        const books = await companyBooks(company.id, args.year);
        const previous = args.previous ?? (await (async () => {
            const {postings} = await companyLedger(company.id);
            const s = bookStatement(postings, args.year - 1);
            return {bilans: s.bilans, rzis: s.rzis};
        })());
        const info = await prisma.documents.findFirst({where: {id: args.additional_info_document_id, companyId: company.id}});
        if (!info?.storageKey) throw new Error('The additional information document has no file');
        const object = await getObject(info.storageKey);
        const pdf = Buffer.from(await object.Body!.transformToByteArray()).toString('base64');
        const h = args.header;
        const xml = statementXml({
            header: {name: h.name, seat: h.seat, pkd: h.pkd, nip: h.nip, krs: h.krs,
                address: {...h.address, nrDomu: h.address.nr_domu, nrLokalu: h.address.nr_lokalu, kodPocztowy: h.address.kod_pocztowy}},
            from: `${args.year}-01-01`, to: `${args.year}-12-31`, preparedOn: args.prepared_on,
            goingConcern: {assumed: args.going_concern.assumed, noThreats: args.going_concern.no_threats, threats: args.going_concern.threats},
            policies: args.policies,
            current: {bilans: books.statement.bilans, rzis: books.statement.rzis},
            previous,
            additionalInfo: {description: args.additional_info_description, fileName: info.fileName, base64: pdf},
        });
        const fileName = `sprawozdanie-finansowe-${args.year}.xml`;
        const storageKey = `invoice/documents/${company.id}/${randomUUID()}-${fileName}`;
        const body = Buffer.from(xml, 'utf8');
        await putPrivateObject({Key: storageKey, Body: body, ContentType: 'application/xml', ContentLength: body.length});
        const document = await prisma.documents.create({data: {companyId: company.id, title: `Sprawozdanie finansowe ${args.year} (XML do podpisu)`,
            kind: 'accounting', storageKey, fileName, mimeType: 'application/xml', size: body.length,
            note: `Wygenerowane z ksiąg ${new Date().toISOString().slice(0, 10)}; do sprawdzenia i podpisu przez zarząd`}});
        return json({document_id: document.id, bilans: books.statement.bilans, rzis: books.statement.rzis, previous,
            checks: books.statement.checks, warnings: books.warnings, ...(args.return_xml ? {xml} : {})});
    });

    const MONTH = z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM');

    server.registerTool('build_jpk', {
        description: 'Compute the monthly VAT returns with the VAT register (JPK_V7M) of consecutive months from the books: '
            + 'issued invoices (sales), purchase documents with Polish VAT (deductions, see vat_period on costs), imports of '
            + 'services on both sides, bad debt relief (set_invoice_bad_debt). Each month carries the surplus (P_62) of the '
            + 'month before; the first takes carried_in. Returns the declaration fields, the register rows and warnings of every '
            + 'month, and with return_xml the XML to sign and send (nothing is sent anywhere). JPK_V7M(2) up to 01.2026, (3) after.',
        inputSchema: {
            company_id: z.string(),
            from: MONTH,
            to: MONTH,
            carried_in: z.number().int().min(0).describe('P_39 of the first month: P_62 of the return of the month before'),
            corrections: z.boolean().describe('true: every month is a correction (CelZlozenia 2), false: a first filing (1)'),
            refunds: z.record(MONTH, z.object({amount: z.number().int().min(1), term: z.enum(['P_540', 'P_55', 'P_56', 'P_560', 'P_58'])}))
                .optional().describe('Months that ask for a refund of the surplus (P_54) and its term'),
            email: z.string().email().describe('Contact e-mail in the file (Podmiot1)'),
            tax_office_code: z.string().regex(/^\d{4}$/).describe('Kod urzędu skarbowego, e.g. 1440 for Warszawa-Wola'),
            created_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/).optional()
                .describe('DataWytworzeniaJPK, defaults to now (UTC); must not be in the future when the file is sent'),
            return_xml: z.boolean().default(false),
        },
        annotations: {readOnlyHint: true},
    }, async (args) => {
        const company = await requireCompany(ctx, args.company_id);
        if (args.from > args.to) throw new Error('from is after to');
        const months = await companyJpk(company.id, args.from, args.to, {
            company: {email: args.email, taxOfficeCode: args.tax_office_code},
            carriedIn: args.carried_in,
            purpose: () => (args.corrections ? 2 : 1),
            refunds: args.refunds,
            createdAt: args.created_at ?? new Date().toISOString().slice(0, 19),
        });
        return json(months.map((m) => ({month: m.month, declaration: m.declaration, warnings: m.register.warnings,
            sales: m.register.sales, purchases: m.register.purchases, ...(args.return_xml ? {xml: m.xml} : {})})));
    });

    server.registerTool('set_invoice_bad_debt', {
        description: 'Bad debt relief (ulga na złe długi, art. 89a ustawy o VAT) of an issued invoice: the month its VAT was '
            + 'taken back in the VAT register, and the month the debtor paid after all (the VAT goes back in). Empty string clears.',
        inputSchema: {
            company_id: z.string(),
            invoice_number: z.string().min(1),
            bad_debt_period: z.union([MONTH, z.literal('')]).optional(),
            bad_debt_paid_period: z.union([MONTH, z.literal('')]).optional(),
        },
    }, async ({company_id, invoice_number, bad_debt_period, bad_debt_paid_period}) => {
        await requireCompany(ctx, company_id);
        const invoice = await prisma.invoices.findFirst({where: {companyId: company_id, livemode: true, number: invoice_number}});
        if (!invoice) throw new Error(`No live invoice ${invoice_number}`);
        const saved = await prisma.invoices.update({where: {id: invoice.id}, data: {
            ...(bad_debt_period !== undefined ? {badDebtPeriod: bad_debt_period || null} : {}),
            ...(bad_debt_paid_period !== undefined ? {badDebtPaidPeriod: bad_debt_paid_period || null} : {}),
        }});
        return json({number: saved.number, badDebtPeriod: saved.badDebtPeriod, badDebtPaidPeriod: saved.badDebtPaidPeriod});
    });

    server.registerTool('list_documents', {
        description: 'Contracts, tax decisions and other files or links of a company',
        inputSchema: {company_id: z.string()},
        annotations: {readOnlyHint: true},
    }, async ({company_id}) => {
        await requireCompany(ctx, company_id);
        const documents = await prisma.documents.findMany({
            where: {companyId: company_id},
            orderBy: [{createdAt: 'desc'}, {title: 'asc'}],
            select: {id: true, title: true, kind: true, url: true, storageKey: true, fileName: true,
                mimeType: true, size: true, note: true, createdAt: true, updatedAt: true},
        });
        return json(documents.map(agentDocument));
    });

    server.registerTool('create_document', {
        description: 'Attach a contract or another file to a company: either a private uploaded file '
            + '(file_base64) or an external link such as Google Drive (url). Files are private and downloadable in the app.',
        inputSchema: {
            company_id: z.string(),
            title: z.string().min(1).max(200),
            kind: z.enum(DOCUMENT_KINDS).default('other'),
            url: HTTP_URL.default('').describe('External link, e.g. Google Drive'),
            note: z.string().max(5000).default(''),
            file_name: z.string().max(255).optional(),
            file_mime: z.string().optional().describe(DOCUMENT_MIME.join(', ')),
            file_base64: z.string().optional().describe('Base64 contents; max 8 MB before encoding'),
        },
    }, async ({company_id, title, kind, url, note, file_name, file_mime, file_base64}) => {
        await requireCompany(ctx, company_id);
        if (!url && !file_base64) throw new Error('Add a file_base64 or a url');

        let storageKey = '';
        let fileName = '';
        let mimeType = '';
        let size = 0;
        if (file_base64) {
            mimeType = file_mime || 'application/pdf';
            if (!(DOCUMENT_MIME as readonly string[]).includes(mimeType)) {
                throw new Error('Unsupported file type: ' + mimeType);
            }
            const buffer = Buffer.from(file_base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
            if (!buffer.length || buffer.length > DOCUMENT_MAX_BYTES) {
                throw new Error('The file must be between 1 byte and 8 MB');
            }
            fileName = file_name || 'document.pdf';
            size = buffer.length;
            storageKey = `invoice/documents/${company_id}/${randomUUID()}-${safeDocumentName(fileName)}`;
            await putPrivateObject({Key: storageKey, Body: buffer, ContentType: mimeType, ContentLength: size});
        }

        const document = await prisma.documents.create({
            data: {companyId: company_id, title, kind, url, note, storageKey, fileName, mimeType, size},
            select: {id: true, title: true, kind: true, url: true, storageKey: true, fileName: true,
                mimeType: true, size: true, note: true, createdAt: true, updatedAt: true},
        });
        return json(agentDocument(document));
    });

    server.registerTool('delete_documents', {
        description: 'Remove company documents (e.g. stale drafts) and their files. A document a cost, a journal entry or '
            + 'a filing points to is kept and reported.',
        inputSchema: {company_id: z.string(), ids: z.array(z.string()).min(1).max(200)},
        annotations: {destructiveHint: true},
    }, async ({company_id, ids}) => {
        await requireCompany(ctx, company_id);
        const deleted: string[] = [];
        const kept: Record<string, string> = {};
        for (const id of ids) {
            const document = await prisma.documents.findFirst({where: {id, companyId: company_id}, select: {id: true, storageKey: true}});
            if (!document) { kept[id] = 'not found'; continue; }
            const used = await prisma.costs.count({where: {companyId: company_id, documentId: id}})
                + await prisma.journalEntries.count({where: {companyId: company_id, documentId: id}})
                + await prisma.filings.count({where: {companyId: company_id, documentIds: {has: id}}});
            if (used) { kept[id] = 'in use'; continue; }
            if (document.storageKey) await deleteObject(document.storageKey);
            await prisma.documents.delete({where: {id}});
            deleted.push(id);
        }
        return json({deleted: deleted.length, kept});
    });

    server.registerTool('record_issued_invoice', {
        description: 'Record a sales invoice issued in the past outside KSeF (another program, before KSeF applied), '
            + 'as it was issued. It is final and never sent to KSeF. Idempotent by number within the company.',
        inputSchema: {
            company_id: z.string(),
            ...invoiceFields,
            paid: z.number().min(0).default(0),
            payment_date: DATE.optional(),
        },
    }, async ({company_id, paid, payment_date, ...input}) => {
        const company = await requireCompany(ctx, company_id);
        const client = await prisma.clients.findFirst({where: {id: input.client_id, companyId: company_id}});
        if (!client) throw new Error('Client not found in this company');
        const data = {
            companyId: company_id,
            clientId: client.id,
            number: input.number,
            issueDate: input.issue_date,
            saleDate: input.sale_date ?? input.issue_date,
            deadlineDate: input.deadline_date ?? dayjs(input.issue_date).add(14, 'day').format('YYYY-MM-DD'),
            issuePlace: input.issue_place || company.defaultIssuePlace,
            currency: getCurrency(input.currency),
            lang: getLanguage(input.lang),
            paymentForm: getPaymentForm(input.payment_form),
            items: items(input.items),
            issuerName: input.issuer_name || company.defaultIssuerName || ctx.user.full_name,
            bankAccountNumber: input.bank_account_number,
            publicNote: input.public_note,
            privateNote: input.private_note,
            paid,
            paymentDate: payment_date,
            livemode: true,
            outsideKsef: true,
        };
        const existing = await prisma.invoices.findFirst({where: {companyId: company_id, number: input.number, livemode: true}});
        if (existing && !existing.outsideKsef) throw new Error(`Invoice ${input.number} already exists and was not recorded as historical`);
        const invoice = existing
            ? await prisma.invoices.update({where: {id: existing.id}, data, include: {client: true}})
            : await prisma.invoices.create({data, include: {client: true}});
        return json(agentInvoice(invoice));
    });

    server.registerTool('create_invoice_draft', {
        description: 'Create an invoice draft. It is not sent anywhere; the user sees it in the app marked as made by '
            + 'this agent. With test_mode it is a test invoice, visible in the test mode of the app. '
            + 'An issue_date in the future schedules it: the draft waits, shows up in the inbox of the app on that day and '
            + 'the user sends it to KSeF then (not earlier). Use it for recurring invoices agreed in advance, one draft per month.',
        inputSchema: {
            company_id: z.string(),
            test_mode: z.boolean().default(false).describe('Test invoice: no legal effect, can go only to KSeF DEMO'),
            ...invoiceFields,
        },
    }, async ({company_id, test_mode, ...input}) => {
        const company = await requireCompany(ctx, company_id);
        const client = await prisma.clients.findFirst({where: {id: input.client_id, companyId: company_id}});
        if (!client) throw new Error('Client not found in this company');
        const invoice = await prisma.invoices.create({
            data: {
                companyId: company_id,
                clientId: client.id,
                number: input.number,
                issueDate: input.issue_date,
                saleDate: input.sale_date ?? input.issue_date,
                deadlineDate: input.deadline_date ?? dayjs(input.issue_date).add(14, 'day').format('YYYY-MM-DD'),
                issuePlace: input.issue_place || company.defaultIssuePlace,
                currency: getCurrency(input.currency),
                lang: getLanguage(input.lang),
                paymentForm: getPaymentForm(input.payment_form),
                items: items(input.items),
                issuerName: input.issuer_name || company.defaultIssuerName || ctx.user.full_name,
                bankAccountNumber: input.bank_account_number || company.defaultBankAccountNumber,
                publicNote: input.public_note || company.defaultPublicNote,
                privateNote: input.private_note,
                paid: 0,
                createdByAgent: ctx.keyName,
                livemode: !test_mode,
            },
            include: {client: true},
        });
        return json(agentInvoice(invoice));
    });

    server.registerTool('update_invoice_draft', {
        description: 'Change an invoice that is not in KSeF yet. Only the given fields change; items replace all items.',
        inputSchema: {
            company_id: z.string(),
            invoice_id: z.string(),
            ...optionalFields(invoiceFields),
        },
    }, async ({company_id, invoice_id, ...input}) => {
        await requireCompany(ctx, company_id);
        await requireDraft(company_id, invoice_id);
        if (input.client_id) {
            const client = await prisma.clients.findFirst({where: {id: input.client_id, companyId: company_id}});
            if (!client) throw new Error('Client not found in this company');
        }
        const invoice = await prisma.invoices.update({
            where: {id: invoice_id},
            data: {
                clientId: input.client_id,
                number: input.number,
                issueDate: input.issue_date,
                saleDate: input.sale_date,
                deadlineDate: input.deadline_date,
                issuePlace: input.issue_place,
                currency: input.currency && getCurrency(input.currency),
                lang: input.lang && getLanguage(input.lang),
                paymentForm: input.payment_form && getPaymentForm(input.payment_form),
                items: input.items && items(input.items),
                issuerName: input.issuer_name,
                bankAccountNumber: input.bank_account_number,
                publicNote: input.public_note,
                privateNote: input.private_note,
                // the human approves what is there now, an older request does not cover the changed invoice
                ksefSendRequestedAt: null,
                ksefSendRequestedBy: null,
                ksefSendRequestNote: null,
            },
            include: {client: true},
        });
        return json(agentInvoice(invoice));
    });

    server.registerTool('validate_ksef_invoice', {
        description: 'Build the KSeF FA(3) XML of a draft and validate it against the XSD, without sending anything',
        inputSchema: {company_id: z.string(), invoice_id: z.string()},
        annotations: {readOnlyHint: true},
    }, async ({company_id, invoice_id}) => {
        await requireCompany(ctx, company_id);
        const invoice = await requireDraft(company_id, invoice_id);
        return json({valid: true, xml: buildFa3(invoice)});
    });

    server.registerTool('request_ksef_send', {
        description: 'Ask the user to send a draft to production KSeF. Nothing is sent now: the user sees the request '
            + 'in the app and approves (sends) or dismisses it. Changing the draft afterwards cancels the request.',
        inputSchema: {
            company_id: z.string(),
            invoice_id: z.string(),
            note: z.string().default('').describe('Why or what to check, shown to the user next to the request'),
        },
    }, async ({company_id, invoice_id, note}) => {
        const company = await requireCompany(ctx, company_id);
        const invoice = await requireDraft(company_id, invoice_id);
        if (!invoice.livemode) throw new Error('This is a test mode invoice, send it to KSeF DEMO with send_to_ksef_demo');
        if (invoice.outsideKsef) throw new Error('This invoice was issued outside KSeF, it is never sent');
        if (!company.ksefTokenEnc) {
            throw new Error('Production KSeF is not connected for this company, ask the user to connect it');
        }
        buildFa3(invoice); // invalid invoices are rejected here, not after the human clicks
        const updated = await prisma.invoices.update({
            where: {id: invoice.id},
            data: {ksefSendRequestedAt: new Date(), ksefSendRequestedBy: ctx.keyName, ksefSendRequestNote: note},
            include: {client: true},
        });
        return json({
            requested: true,
            message: `Invoice ${updated.number} waits for the user to approve it in the app. It is NOT in KSeF yet.`,
            invoice: agentInvoice(updated),
        });
    });

    server.registerTool('send_to_ksef_demo', {
        description: 'Send a test mode invoice to KSeF DEMO (pre-production, no legal effect) to check it is accepted',
        inputSchema: {company_id: z.string(), invoice_id: z.string()},
        annotations: {openWorldHint: true},
    }, async ({company_id, invoice_id}) => {
        await requireCompany(ctx, company_id);
        const invoice = await requireDraft(company_id, invoice_id);
        if (invoice.livemode) {
            throw new Error('This is a live invoice, it can only go to production KSeF through request_ksef_send');
        }
        return json(agentInvoice(await sendStoredInvoice(invoice_id, company_id)));
    });

    return server;
}
