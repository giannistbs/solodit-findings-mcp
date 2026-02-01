import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { PDFParse } from "pdf-parse";
import { load } from "cheerio";

const BASE_URL = "https://solodit.cyfrin.io/api/v1/solodit";

const OptionSchema = z.object({
  value: z.string().min(1),
  label: z.string().optional(),
});

const ImpactSchema = z.enum(["HIGH", "MEDIUM", "LOW", "GAS"]);

const ReportedSchema = z.object({
  value: z.enum(["30", "60", "90", "after", "alltime"]),
  label: z.string().optional(),
});

const numberString = z.preprocess((value) => {
  if (value === undefined || value === null) return undefined;
  return typeof value === "number" ? String(value) : value;
}, z.string());

const FiltersSchema = z
  .object({
    keywords: z.string().optional(),
    impact: z.array(ImpactSchema).optional(),
    firms: z.array(OptionSchema).optional(),
    tags: z.array(OptionSchema).optional(),
    protocol: z.string().optional(),
    protocolCategory: z.array(OptionSchema).optional(),
    forked: z.array(OptionSchema).optional(),
    languages: z.array(OptionSchema).optional(),
    user: z.string().optional(),
    minFinders: numberString.optional(),
    maxFinders: numberString.optional(),
    reported: ReportedSchema.optional(),
    reportedAfter: z.string().optional(),
    qualityScore: z.number().min(0).max(5).optional(),
    rarityScore: z.number().min(0).max(5).optional(),
    sortField: z.enum(["Recency", "Quality", "Rarity"]).optional(),
    sortDirection: z.enum(["Desc", "Asc"]).optional(),
  })
  .partial();

const SearchInputSchema = z.object({
  page: z.number().int().min(1).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
  filters: FiltersSchema.optional(),
  includeContent: z.boolean().optional(),
  includeReportText: z.boolean().optional(),
  reportTextMaxChars: z.number().int().min(1).optional(),
});

type SearchInput = z.infer<typeof SearchInputSchema>;

type SoloditResponse = {
  findings?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  rateLimit?: Record<string, unknown>;
  message?: string;
};

function extractTags(finding: Record<string, any>): string[] {
  const tags = finding.issues_issuetagscore ?? [];
  return tags
    .map((entry: any) => entry?.tags_tag?.title)
    .filter((value: any): value is string => typeof value === "string");
}

function extractFinders(finding: Record<string, any>): string[] {
  const finders = finding.issues_issue_finders ?? [];
  return finders
    .map((entry: any) => entry?.wardens_warden?.handle)
    .filter((value: any): value is string => typeof value === "string");
}

function extractProtocolCategories(finding: Record<string, any>) {
  const categories =
    finding?.protocols_protocol?.protocols_protocolcategoryscore ?? [];
  return categories
    .map((entry: any) => ({
      title: entry?.protocols_protocolcategory?.title,
      score: entry?.score,
    }))
    .filter(
      (entry: any) =>
        typeof entry.title === "string" && typeof entry.score === "number"
    );
}

function trimFinding(finding: Record<string, any>, includeContent: boolean) {
  const firmName =
    finding.firm_name ?? finding.auditfirms_auditfirm?.name ?? null;
  const protocolName =
    finding.protocol_name ?? finding.protocols_protocol?.name ?? null;

  return {
    id: finding.id ?? null,
    slug: finding.slug ?? null,
    title: finding.title ?? null,
    impact: finding.impact ?? null,
    quality_score: finding.quality_score ?? null,
    rarity_score: finding.general_score ?? null,
    report_date: finding.report_date ?? null,
    firm_name: firmName,
    protocol_name: protocolName,
    protocol_categories: extractProtocolCategories(finding),
    finders: extractFinders(finding),
    tags: extractTags(finding),
    source_link: finding.source_link ?? null,
    github_link: finding.github_link ?? null,
    pdf_link: finding.pdf_link ?? null,
    pdf_page_from: finding.pdf_page_from ?? null,
    contest_link: finding.contest_link ?? null,
    contest_prize_txt: finding.contest_prize_txt ?? null,
    sponsor_name: finding.sponsor_name ?? null,
    sponsor_link: finding.sponsor_link ?? null,
    summary: finding.summary ?? null,
    content: includeContent ? finding.content ?? null : undefined,
  };
}

function normalizeWhitespace(text: string) {
  return text
    .replace(/\u00a0/g, " ")
    .replace(/\r/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isPdfUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.pathname.toLowerCase().endsWith(".pdf");
  } catch {
    return url.toLowerCase().includes(".pdf");
  }
}

async function fetchPdfText(url: string) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`PDF fetch failed (${response.status})`);
  }
  const arrayBuffer = await response.arrayBuffer();
  const parser = new PDFParse({ data: Buffer.from(arrayBuffer) });
  const data = await parser.getText();
  return normalizeWhitespace(data.text ?? "");
}

async function fetchHtmlTextWithPdfLinks(url: string) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`HTML fetch failed (${response.status})`);
  }
  const html = await response.text();
  const $ = load(html);
  $("script, style, noscript, svg").remove();
  const text = $("body").text() || $.text();

  const pdfLinks = new Set<string>();
  const baseUrl = new URL(url);
  $("[href], [src]").each((_index, element) => {
    const href = $(element).attr("href");
    const src = $(element).attr("src");
    for (const value of [href, src]) {
      if (!value || !value.toLowerCase().includes(".pdf")) continue;
      try {
        const absolute = new URL(value, baseUrl).toString();
        pdfLinks.add(absolute);
      } catch {
        // ignore invalid urls
      }
    }
  });

  return {
    text: normalizeWhitespace(text),
    pdfLinks: Array.from(pdfLinks),
  };
}

function truncateText(text: string, maxChars?: number) {
  if (!maxChars || text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n...[truncated]`,
    truncated: true,
  };
}

async function extractReportText(
  finding: Record<string, any>,
  maxChars?: number
) {
  const pdfLink = finding.pdf_link ?? null;
  const sourceLink = finding.source_link ?? null;

  const candidates: Array<{ url: string; type: "pdf" | "source" }> = [];
  if (pdfLink) {
    candidates.push({ url: pdfLink, type: "pdf" });
  }
  if (sourceLink) {
    const sourceIsPdf = isPdfUrl(sourceLink);
    const type = sourceIsPdf ? "pdf" : "source";
    if (!candidates.some((entry) => entry.url === sourceLink)) {
      candidates.push({ url: sourceLink, type });
    }
  }

  if (candidates.length === 0) {
    return {
      report_text: null,
      report_text_source: null,
      report_text_type: null,
      report_text_truncated: false,
      report_text_error: "No report link available.",
    };
  }

  let lastError: string | null = null;

  for (const candidate of candidates) {
    try {
      if (candidate.type === "pdf") {
        const text = await fetchPdfText(candidate.url);
        if (text) {
          const { text: finalText, truncated } = truncateText(text, maxChars);
          return {
            report_text: finalText,
            report_text_source: candidate.url,
            report_text_type: candidate.type,
            report_text_truncated: truncated,
          };
        }
      } else {
        const { text, pdfLinks } = await fetchHtmlTextWithPdfLinks(
          candidate.url
        );
        const htmlText = text ?? "";
        if (htmlText.length >= 200) {
          const { text: finalText, truncated } = truncateText(
            htmlText,
            maxChars
          );
          return {
            report_text: finalText,
            report_text_source: candidate.url,
            report_text_type: candidate.type,
            report_text_truncated: truncated,
          };
        }

        for (const pdfLink of pdfLinks) {
          try {
            const pdfText = await fetchPdfText(pdfLink);
            if (pdfText) {
              const { text: finalText, truncated } = truncateText(
                pdfText,
                maxChars
              );
              return {
                report_text: finalText,
                report_text_source: pdfLink,
                report_text_type: "pdf",
                report_text_truncated: truncated,
              };
            }
          } catch (error) {
            lastError = error instanceof Error ? error.message : String(error);
          }
        }

        if (htmlText) {
          const { text: finalText, truncated } = truncateText(
            htmlText,
            maxChars
          );
          return {
            report_text: finalText,
            report_text_source: candidate.url,
            report_text_type: candidate.type,
            report_text_truncated: truncated,
            report_text_warning:
              "Report text appears very short; source may require JS rendering.",
          };
        }
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    report_text: null,
    report_text_source: null,
    report_text_type: null,
    report_text_truncated: false,
    report_text_error: lastError ?? "No report text extracted.",
  };
}

async function searchFindings(input: SearchInput) {
  const apiKey = process.env.SOLODIT_API_KEY;
  if (!apiKey) {
    throw new Error("SOLODIT_API_KEY is not set in the environment.");
  }

  const page = input.page ?? 1;
  const pageSize = input.pageSize ?? 50;
  const includeContent = input.includeContent ?? false;
  const includeReportText = input.includeReportText ?? true;
  const reportTextMaxChars = input.reportTextMaxChars;

  const payload: Record<string, unknown> = { page, pageSize };
  if (input.filters && Object.keys(input.filters).length > 0) {
    payload.filters = input.filters;
  }

  const response = await fetch(`${BASE_URL}/findings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Cyfrin-API-Key": apiKey,
    },
    body: JSON.stringify(payload),
  });

  const text = await response.text();
  let data: SoloditResponse | null = null;

  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }

  if (!response.ok) {
    const message = data?.message ?? text ?? `Request failed: ${response.status}`;
    throw new Error(message);
  }

  const findings: Array<Record<string, unknown>> = [];
  for (const finding of data?.findings ?? []) {
    const base = trimFinding(finding, includeContent);
    if (includeReportText) {
      const report = await extractReportText(finding, reportTextMaxChars);
      findings.push({ ...base, ...report });
    } else {
      findings.push(base);
    }
  }

  return {
    findings,
    metadata: data?.metadata ?? null,
    rateLimit: data?.rateLimit ?? null,
  };
}

const server = new Server(
  {
    name: "solodit-findings-mcp",
    version: "1.0.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "search_findings",
      description:
        "Search Solodit findings with optional filters and pagination.",
      inputSchema: toJsonSchemaCompat(SearchInputSchema),
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "search_findings") {
    return {
      content: [{ type: "text", text: `Unknown tool: ${request.params.name}` }],
      isError: true,
    };
  }

  const parsed = SearchInputSchema.safeParse(request.params.arguments ?? {});
  if (!parsed.success) {
    return {
      content: [
        {
          type: "text",
          text: `Invalid input: ${parsed.error.message}`,
        },
      ],
      isError: true,
    };
  }

  try {
    const result = await searchFindings(parsed.data);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      content: [{ type: "text", text: message }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
