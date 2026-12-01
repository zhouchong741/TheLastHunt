const axios = require('axios');
const cheerio = require('cheerio');
const logger = require('./logger');

class WebScraper {
  constructor(config = {}) {
    this.config = config;
    this.userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

    // Algolia 配置（The Last Hunt 官方只读凭据）
    this.algolia = {
      appId: process.env.ALGOLIA_APP_ID || config.algolia_app_id || '2YG4O6L95L',
      apiKey: process.env.ALGOLIA_API_KEY || config.algolia_api_key || 'e8b31524fd0d708f603240f2bfaec48a',
      indexName: process.env.ALGOLIA_INDEX || config.algolia_index || 'PRODUCTS_TLH_en-CA'
    };
  }

  buildAlgoliaParams(url, options = {}) {
    try {
      const { hitsPerPage = 0, page = 0, minDiscount = null } = options;
      const parsed = new URL(url);
      const pathname = parsed.pathname;
      const searchParams = parsed.searchParams;

      const filters = [];
      const facetFilters = [];

      // 1. 处理分类路径，如 /c/patagonia 或 /c/all
      const categoryMatch = pathname.match(/\/c\/([^/?#]+)/);
      if (categoryMatch) {
        filters.push(`categories: ${categoryMatch[1]}`);
      }

      // 2. 处理 search?query=...
      const query = searchParams.get('query') || '';

      // 3. 处理品牌筛选 brand_name=icebreaker%2CPatagonia
      const brandParam = searchParams.get('brand_name');
      if (brandParam) {
        const brands = brandParam.split(',').map(b => decodeURIComponent(b).trim()).filter(Boolean);
        if (brands.length > 0) {
          facetFilters.push(brands.map(b => `attributes.brand_name: ${b}`));
        }
      }

      // 4. 处理尺码筛选 size_1=S%2CM%2CL
      const sizeParam = searchParams.get('size_1');
      if (sizeParam) {
        const sizes = sizeParam.split(',').map(s => decodeURIComponent(s).trim()).filter(Boolean);
        if (sizes.length > 0) {
          facetFilters.push(sizes.map(s => `attributes.size_1: ${s}`));
        }
      }

      // 5. 处理折扣率 discounted_percent=50%3A 或显式下限 minDiscount
      const discountParam = searchParams.get('discounted_percent');
      if (discountParam) {
        const discMatch = discountParam.match(/(\d+)/);
        if (discMatch) {
          const bound = minDiscount != null ? Math.max(Number(discMatch[1]), Number(minDiscount)) : Number(discMatch[1]);
          filters.push(`discounted_percent>=${bound}`);
        }
      } else if (minDiscount != null) {
        filters.push(`discounted_percent>=${Number(minDiscount)}`);
      }

      const params = new URLSearchParams({
        hitsPerPage: String(hitsPerPage),
        analytics: 'false',
        clickAnalytics: 'false'
      });
      if (page > 0) {
        params.set('page', String(page));
      }

      if (query) {
        params.set('query', query);
      }
      if (filters.length > 0) {
        params.set('filters', filters.join(' AND '));
      }
      if (facetFilters.length > 0) {
        params.set('facetFilters', JSON.stringify(facetFilters));
      }

      return params.toString();
    } catch (e) {
      logger.warn(`Failed to parse Algolia params from URL ${url}: ${e.message}`);
      return null;
    }
  }

  async queryAlgolia(params) {
    const endpoint = `https://${this.algolia.appId.toLowerCase()}-dsn.algolia.net/1/indexes/*/queries`;
    const response = await axios.post(
      endpoint,
      {
        requests: [
          {
            indexName: this.algolia.indexName,
            params
          }
        ]
      },
      {
        headers: {
          'X-Algolia-Application-Id': this.algolia.appId,
          'X-Algolia-API-Key': this.algolia.apiKey,
          'Content-Type': 'application/json'
        },
        timeout: 15000
      }
    );
    return response.data?.results?.[0];
  }

  async scrapeWithAlgolia(url) {
    const params = this.buildAlgoliaParams(url);
    if (!params) {
      throw new Error(`Cannot construct Algolia query for ${url}`);
    }

    const result = await this.queryAlgolia(params);
    if (result && typeof result.nbHits === 'number') {
      logger.info(`[Algolia] Found product count for ${url}: ${result.nbHits}`);
      return result.nbHits;
    }

    throw new Error('Algolia did not return a valid nbHits count');
  }

  async scrapeDiscountProducts(urlInfo, minDiscount = 60, maxRetries = 3, retryDelay = 5000) {
    const { url, name } = urlInfo;
    let lastError;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const firstParams = this.buildAlgoliaParams(url, { hitsPerPage: 1000, page: 0, minDiscount });
        if (!firstParams) {
          throw new Error(`Cannot construct Algolia query for ${url}`);
        }
        const firstRes = await this.queryAlgolia(firstParams);
        if (!firstRes || !Array.isArray(firstRes.hits)) {
          throw new Error('Algolia did not return valid hits');
        }

        const hits = [...firstRes.hits];
        const nbPages = Number(firstRes.nbPages || 1);
        for (let page = 1; page < nbPages; page++) {
          const nextParams = this.buildAlgoliaParams(url, { hitsPerPage: 1000, page, minDiscount });
          const nextRes = await this.queryAlgolia(nextParams);
          if (nextRes && Array.isArray(nextRes.hits)) {
            hits.push(...nextRes.hits);
          }
        }

        const byId = new Map();
        for (const hit of hits) {
          const product = WebScraper.extractDiscountProduct(hit, name, minDiscount);
          if (product && !byId.has(product.id)) {
            byId.set(product.id, product);
          }
        }
        return Array.from(byId.values());
      } catch (error) {
        lastError = error;
        logger.warn(`Algolia discount scrape failed for ${url} (attempt ${attempt}/${maxRetries}): ${error.message}`);
        if (attempt < maxRetries) {
          await this.sleep(retryDelay);
        }
      }
    }

    throw lastError;
  }

  static _toNumberList(value) {
    if (Array.isArray(value)) {
      return value.map(Number).filter(n => Number.isFinite(n));
    }
    const num = Number(value);
    return Number.isFinite(num) ? [num] : [];
  }

  static _formatCents(cents) {
    const dollars = Number(cents) / 100;
    return Number.isInteger(dollars) ? dollars : Number(dollars.toFixed(2));
  }

  static _normalizeGenderType(hit) {
    const rawGender = hit?.attributes?.gender;
    const list = Array.isArray(rawGender) ? rawGender : (rawGender ? [rawGender] : []);
    const lower = list.map(g => String(g).trim().toLowerCase()).filter(Boolean);
    if (lower.some(g => g === 'unisex')) return 'unisex';
    if (lower.some(g => /kid|youth|boy|girl|junior|toddler|infant/.test(g))) return 'kids';
    const hasMen = lower.some(g => g === 'men' || g === 'mens' || g === "men's");
    const hasWomen = lower.some(g => g === 'women' || g === 'womens' || g === "women's");
    if (hasMen && hasWomen) return 'unisex';
    if (hasMen) return 'men';
    if (hasWomen) return 'women';
    return 'unisex';
  }

  static extractDiscountProduct(hit, monitorName = '', minDiscount = 60) {
    if (!hit || typeof hit !== 'object') return null;
    const slug = String(hit.slug || '').trim().replace(/^\/+/, '');
    const title = String(hit.name || '').trim();
    if (!slug || !title) return null;

    const origCentsList = WebScraper._toNumberList(hit.original_price?.CAD?.centAmount);
    const origCents = origCentsList.length > 0 ? origCentsList[0] : null;

    let bestDiscountPct = null;
    let bestPriceCents = null;
    let bestImageUrl = String(hit.image_url || '').trim();
    let bestColor = '';

    const thumbnails = Array.isArray(hit.thumbnails) ? hit.thumbnails : [];
    const eligibleThumbs = [];
    for (const thumb of thumbnails) {
      if (!thumb || typeof thumb !== 'object') continue;
      const tDiscs = WebScraper._toNumberList(thumb.discounted_percent);
      const tCents = WebScraper._toNumberList(thumb.price?.CAD?.centAmount);
      const tMaxDisc = tDiscs.length > 0 ? Math.max(...tDiscs) : null;
      const tMinCents = tCents.length > 0 ? Math.min(...tCents) : null;
      if (tMaxDisc != null && tMaxDisc >= minDiscount && tMinCents != null && tMinCents > 0) {
        eligibleThumbs.push({
          disc: tMaxDisc,
          cents: tMinCents,
          imageUrl: String(thumb.image_url || '').trim(),
          color: String(thumb.color_name || '').trim()
        });
      }
    }

    if (eligibleThumbs.length > 0) {
      eligibleThumbs.sort((a, b) => (a.cents - b.cents) || (b.disc - a.disc));
      const picked = eligibleThumbs[0];
      bestDiscountPct = picked.disc;
      bestPriceCents = picked.cents;
      if (picked.imageUrl) bestImageUrl = picked.imageUrl;
      bestColor = picked.color;
    } else if (thumbnails.length === 0) {
      const discs = WebScraper._toNumberList(hit.discounted_percent);
      const cents = WebScraper._toNumberList(hit.price?.CAD?.centAmount);
      const maxDisc = discs.length > 0 ? Math.max(...discs) : null;
      const minCents = cents.length > 0 ? Math.min(...cents) : null;
      if (maxDisc != null && maxDisc >= minDiscount && minCents != null && minCents > 0) {
        bestDiscountPct = maxDisc;
        bestPriceCents = minCents;
      }
    }

    if (bestDiscountPct == null || bestPriceCents == null || bestDiscountPct < minDiscount) {
      return null;
    }

    const discountedPrice = WebScraper._formatCents(bestPriceCents);
    const originalPrice = origCents && origCents > bestPriceCents
      ? WebScraper._formatCents(origCents)
      : Number((discountedPrice / (1 - bestDiscountPct / 100)).toFixed(2));

    const brandFallback = String(monitorName || '').replace(/\s+Products$/i, '').trim() || 'Unknown';
    const brand = String(hit.attributes?.brand_name || '').trim() || brandFallback;
    const rawSizes = Array.isArray(hit.attributes?.size_1) ? hit.attributes.size_1 : [];
    const sizes = Array.from(new Set(rawSizes.map(s => String(s).trim()).filter(Boolean)));
    const displayName = bestColor && !title.toLowerCase().includes(bestColor.toLowerCase())
      ? `${title} - ${bestColor}`
      : title;

    return {
      id: String(hit.objectID || slug),
      brand,
      monitor_name: monitorName || brandFallback,
      name: displayName,
      type: WebScraper._normalizeGenderType(hit),
      original_price: originalPrice,
      discounted_price: discountedPrice,
      currency: 'CAD',
      discount_pct: bestDiscountPct,
      discount: `${bestDiscountPct}% off`,
      sizes,
      url: `https://www.thelasthunt.com/p/${slug}`,
      image_url: bestImageUrl
    };
  }

  async scrapeProductCount(urlInfo, maxRetries = 3, retryDelay = 5000) {
    const { url } = urlInfo;

    // 优先尝试 Algolia API 极速查询
    try {
      return await this.scrapeWithAlgolia(url);
    } catch (algoliaError) {
      logger.warn(`Algolia direct query failed for ${url}: ${algoliaError.message}; falling back to HTML fetch...`);
    }

    // Algolia 失败时的备用兜底逻辑：抓取网页并解析 Next.js 数据
    let lastError;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        logger.info(`[Fallback HTML] Scraping URL: ${url} (Attempt ${attempt}/${maxRetries})`);

        const response = await axios.get(url, {
          headers: {
            'User-Agent': this.userAgent,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.5'
          },
          timeout: 30000
        });

        const nextDataCount = this.extractFromNextData(response.data);
        if (typeof nextDataCount === 'number' && nextDataCount >= 0) {
          return nextDataCount;
        }

        const cheerioCount = this.extractWithCheerio(response.data);
        return cheerioCount;
      } catch (error) {
        lastError = error;
        logger.error(`Error scraping ${url} on attempt ${attempt}: ${error.message}`);
        if (attempt < maxRetries) {
          await this.sleep(retryDelay);
        }
      }
    }

    logger.error(`Failed to scrape ${url} after ${maxRetries} attempts: ${lastError.message}`);
    throw lastError;
  }

  extractFromNextData(html) {
    try {
      const idx = html.indexOf('{"props":');
      if (idx === -1) return null;
      const endIdx = html.indexOf('</script>', idx);
      if (endIdx === -1) return null;

      const data = JSON.parse(html.substring(idx, endIdx));
      const initResults = data?.props?.pageProps?.serverState?.initialResults || {};
      const productKey = Object.keys(initResults).find(k => k.includes('PRODUCTS'));
      if (productKey && initResults[productKey]) {
        const prod = initResults[productKey];
        if (typeof prod.nbHits === 'number') return prod.nbHits;
        if (Array.isArray(prod.results) && prod.results[0] && typeof prod.results[0].nbHits === 'number') {
          return prod.results[0].nbHits;
        }
      }
      return null;
    } catch (e) {
      logger.warn(`Next.js JSON parse failed: ${e.message}`);
      return null;
    }
  }

  extractWithCheerio(html) {
    const $ = cheerio.load(html);
    let count = 0;
    $('h1, span, div, p').each((_, el) => {
      const text = $(el).text().trim();
      if (/(\d+)\s*(results?|products?)/i.test(text)) {
        const match = text.match(/(\d+)/);
        if (match) {
          count = parseInt(match[1], 10);
          return false;
        }
      }
    });
    return count;
  }

  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

module.exports = WebScraper;
