// Web-search vendor pages, split out of settingsSchema.ts to stay under the
// 500-line source ceiling. Display-only data: no logic lives here.
import { secret, type SettingsVendorPage } from './settingsFields';

export const WEB_SEARCH_VENDORS: readonly SettingsVendorPage[] = [
  { key: 'web/keenable', vendor: 'keenable', title: 'Keenable',
    note: "Web search and page reading with no account and no API key: web_search returns titles, URLs and snippets, web_browser returns the page as Markdown. Pick Keenable under \"Search / page reading\" and it works with no key; the anonymous endpoints are rate-limited per IP (10 per second, 1,000 per hour). A Keenable API key is optional and only raises those limits. Screenshots, page actions, structured extraction, other formats and mapping / crawling / batch scraping always go through Firecrawl.",
    fields: [secret('KEENABLE_API_KEY', "API key (optional, only raises rate limits)")] },
  { key: 'web/firecrawl', vendor: 'firecrawl', title: 'Firecrawl',
    note: "The same key also backs Stock Media: Firecrawl fills image searches the official stock platforms did not return, and supplies video when Pixabay is not configured. It is not a stock provider/platforms value, so leave it out of stock searches.",
    fields: [secret('FIRECRAWL_API_KEY', 'API Key')] },
];
