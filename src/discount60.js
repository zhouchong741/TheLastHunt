const fs = require('fs').promises;
const path = require('path');
const logger = require('./logger');

const DEFAULT_MIN_DISCOUNT = 60;
const DEFAULT_OUTPUT_FILE = path.join(__dirname, '..', 'tlh_60off.json');
const DEFAULT_VIEW_URL = 'https://discount.dreamforme.cloud/?source=tlh60#products';

function getBeijingTimestamp(slash = false) {
  const formatted = new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }).replace('T', ' ');
  return slash ? formatted.replace(/-/g, '/') : formatted;
}

function formatBrandLabel(monitorName) {
  const cleaned = String(monitorName || '').replace(/\s+Products$/i, '').trim();
  return cleaned || String(monitorName || 'Unknown').trim();
}

function getEligibleMonitorUrls(config = {}) {
  if (Array.isArray(config.discount60_urls)) {
    return config.discount60_urls;
  }
  const urls = Array.isArray(config.monitoring_urls) ? config.monitoring_urls : [];
  return urls.filter(item => {
    if (!item || !item.url) return false;
    try {
      const parsed = new URL(item.url);
      return !parsed.searchParams.has('discounted_percent');
    } catch {
      return !String(item.url).includes('discounted_percent=');
    }
  });
}

function _stableProductSignature(product) {
  return JSON.stringify({
    id: product.id,
    brand: product.brand,
    monitor_name: product.monitor_name,
    name: product.name,
    type: product.type,
    original_price: product.original_price,
    discounted_price: product.discounted_price,
    currency: product.currency,
    discount_pct: product.discount_pct,
    discount: product.discount,
    sizes: product.sizes,
    url: product.url,
    image_url: product.image_url
  });
}

function toProductMap(products = []) {
  const map = new Map();
  for (const item of products) {
    if (item && item.id) {
      map.set(item.id, item);
    }
  }
  return map;
}

function formatChangeDesc(prevProducts = [], currProducts = []) {
  const prevMap = toProductMap(prevProducts);
  const currMap = toProductMap(currProducts);
  const diff = currMap.size - prevMap.size;
  if (diff > 0) return `+${diff}`;
  if (diff < 0) return `${diff}`;

  let added = 0;
  let removed = 0;
  for (const id of currMap.keys()) {
    if (!prevMap.has(id)) added += 1;
  }
  for (const id of prevMap.keys()) {
    if (!currMap.has(id)) removed += 1;
  }
  if (added > 0 || removed > 0) {
    return `上新 ${added} / 下架 ${removed}`;
  }

  for (const [id, currItem] of currMap.entries()) {
    const prevItem = prevMap.get(id);
    if (!prevItem || _stableProductSignature(prevItem) !== _stableProductSignature(currItem)) {
      return '价格或信息更新';
    }
  }
  return '0';
}

class Discount60Monitor {
  constructor(config = {}, { scraper, notifier } = {}) {
    this.config = config;
    this.scraper = scraper;
    this.notifier = notifier;
    this.minDiscount = Number(config.discount60_min_percent || DEFAULT_MIN_DISCOUNT);
    this.outputFile = process.env.TLH_60OFF_FILE || config.discount60_file || DEFAULT_OUTPUT_FILE;
    const publicSite = process.env.PUBLIC_SITE_URL || '';
    this.viewUrl = config.discount60_view_url
      || (publicSite ? `${publicSite.replace(/\/+$/, '')}/?source=tlh60#products` : DEFAULT_VIEW_URL);
  }

  async loadSnapshot() {
    try {
      const raw = await fs.readFile(this.outputFile, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (err) {
      if (err.code !== 'ENOENT') {
        logger.warn(`Failed to read TLH 60%+ snapshot ${this.outputFile}: ${err.message}`);
      }
      return null;
    }
  }

  async saveSnapshot(snapshot) {
    const dir = path.dirname(this.outputFile);
    await fs.mkdir(dir, { recursive: true });
    const tmpFile = `${this.outputFile}.tmp`;
    try {
      await fs.writeFile(tmpFile, JSON.stringify(snapshot, null, 2), 'utf8');
      await fs.rename(tmpFile, this.outputFile);
    } catch (err) {
      try {
        await fs.unlink(tmpFile);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  async runCheck() {
    const startedAt = Date.now();
    const eligibleUrls = getEligibleMonitorUrls(this.config);
    if (eligibleUrls.length === 0) {
      return {
        success: true,
        skipped: true,
        changed: false,
        notified: false,
        totalCount: 0,
        prevTotal: null,
        totalDesc: '0',
        brands: [],
        viewUrl: this.viewUrl,
        duration: Date.now() - startedAt
      };
    }

    const previousSnapshot = await this.loadSnapshot();
    const prevProductsAll = Array.isArray(previousSnapshot?.products) ? previousSnapshot.products : [];

    // 并发拉取所有合格品牌的 60%+ 商品列表
    const perBrandResults = await Promise.all(
      eligibleUrls.map(async urlInfo => {
        const products = await this.scraper.scrapeDiscountProducts(
          urlInfo,
          this.minDiscount,
          this.config.max_retries || 3,
          (this.config.retry_delay_seconds || 5) * 1000
        );
        return {
          urlInfo,
          brandLabel: formatBrandLabel(urlInfo.name),
          products
        };
      })
    );

    // 合并全部 60%+ 商品，按 id 去重并按折扣降序、折后价升序排序
    const mergedById = new Map();
    const brandSummaries = [];
    for (const entry of perBrandResults) {
      const monitorName = entry.urlInfo.name;
      const prevForBrand = prevProductsAll.filter(
        p => (p.monitor_name && p.monitor_name === monitorName)
          || (!p.monitor_name && formatBrandLabel(p.brand) === entry.brandLabel)
      );
      const prevBrandMeta = Array.isArray(previousSnapshot?.brands)
        ? previousSnapshot.brands.find(b => b.monitor_name === monitorName || b.name === entry.brandLabel)
        : null;
      const prevCount = previousSnapshot
        ? (prevForBrand.length || (prevBrandMeta ? Number(prevBrandMeta.count || 0) : 0))
        : null;
      const desc = previousSnapshot
        ? formatChangeDesc(prevForBrand, entry.products)
        : `+${entry.products.length}`;

      brandSummaries.push({
        name: entry.brandLabel,
        monitor_name: monitorName,
        prevCount,
        count: entry.products.length,
        desc
      });

      for (const prod of entry.products) {
        if (!mergedById.has(prod.id)) {
          mergedById.set(prod.id, prod);
        }
      }
    }

    const currProducts = Array.from(mergedById.values()).sort(
      (a, b) => (b.discount_pct - a.discount_pct) || (a.discounted_price - b.discounted_price)
    );

    const prevTotal = previousSnapshot ? prevProductsAll.length : null;
    const totalDesc = previousSnapshot
      ? formatChangeDesc(prevProductsAll, currProducts)
      : `+${currProducts.length}`;
    const hasChanged = !previousSnapshot || totalDesc !== '0' || brandSummaries.some(b => b.desc !== '0');

    const snapshot = {
      updated_at: getBeijingTimestamp(false),
      min_discount: this.minDiscount,
      total_count: currProducts.length,
      brands: brandSummaries.map(b => ({
        name: b.name,
        monitor_name: b.monitor_name,
        count: b.count
      })),
      products: currProducts
    };

    let notified = false;
    if (hasChanged) {
      await this.saveSnapshot(snapshot);
      if (this.notifier && typeof this.notifier.sendDiscount60Notification === 'function') {
        notified = await this.notifier.sendDiscount60Notification({
          timestamp: getBeijingTimestamp(true),
          brands: brandSummaries,
          prevTotal,
          totalCount: currProducts.length,
          totalDesc,
          viewUrl: this.viewUrl
        });
      }
    }

    return {
      success: true,
      skipped: false,
      changed: hasChanged,
      notified,
      totalCount: currProducts.length,
      prevTotal,
      totalDesc,
      brands: brandSummaries,
      viewUrl: this.viewUrl,
      outputFile: this.outputFile,
      duration: Date.now() - startedAt
    };
  }
}

module.exports = {
  Discount60Monitor,
  formatBrandLabel,
  getEligibleMonitorUrls,
  formatChangeDesc
};
