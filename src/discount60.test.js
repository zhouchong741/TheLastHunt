const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const WebScraper = require('./scraper');
const FeishuNotifier = require('./notifier');
const {
  Discount60Monitor,
  formatBrandLabel,
  getEligibleMonitorUrls,
  formatChangeDesc
} = require('./discount60');

test('getEligibleMonitorUrls 过滤掉带显式折扣条件的复合链接，保留监控品牌', () => {
  const config = {
    monitoring_urls: [
      { name: 'Patagonia Products', url: 'https://www.thelasthunt.com/c/patagonia' },
      { name: 'Icebreaker Products', url: 'https://www.thelasthunt.com/c/icebreaker' },
      { name: 'The North Face Products', url: 'https://www.thelasthunt.com/c/the-north-face' },
      { name: 'MountainHardwear Products', url: 'https://www.thelasthunt.com/c/mountain-hardwear' },
      {
        name: 'Icebreaker&Patagonia50%',
        url: 'https://www.thelasthunt.com/c/all?brand_name=icebreaker%2CPatagonia&discounted_percent=50%3A'
      }
    ]
  };

  const eligible = getEligibleMonitorUrls(config);
  assert.equal(eligible.length, 4);
  assert.deepEqual(
    eligible.map(i => formatBrandLabel(i.name)),
    ['Patagonia', 'Icebreaker', 'The North Face', 'MountainHardwear']
  );
});

test('buildAlgoliaParams 支持附加 minDiscount=60 与分页参数', () => {
  const scraper = new WebScraper();
  const paramsStr = scraper.buildAlgoliaParams('https://www.thelasthunt.com/c/patagonia', {
    hitsPerPage: 1000,
    page: 1,
    minDiscount: 60
  });
  const params = new URLSearchParams(paramsStr);
  assert.equal(params.get('hitsPerPage'), '1000');
  assert.equal(params.get('page'), '1');
  assert.equal(params.get('filters'), 'categories: patagonia AND discounted_percent>=60');
});

test('extractDiscountProduct 正确提取无缩略图商品与多色缩略图最低 60%+ 价格', () => {
  const plainHit = {
    objectID: 'PAT-58096',
    name: "Quandary Short 7\" - Women's",
    slug: 'patagonia-pat-58096',
    discounted_percent: [60],
    original_price: { CAD: { centAmount: 9900 } },
    price: { CAD: { centAmount: [3960] } },
    image_url: 'https://s3.amazonaws.com/syncpigeon/alti_prod/images/pat-58096.jpg',
    thumbnails: [],
    attributes: { brand_name: 'Patagonia', size_1: ['14'], gender: ['Women'] }
  };

  const prod1 = WebScraper.extractDiscountProduct(plainHit, 'Patagonia Products', 60);
  assert.equal(prod1.id, 'PAT-58096');
  assert.equal(prod1.brand, 'Patagonia');
  assert.equal(prod1.type, 'women');
  assert.equal(prod1.original_price, 99);
  assert.equal(prod1.discounted_price, 39.6);
  assert.equal(prod1.currency, 'CAD');
  assert.equal(prod1.discount_pct, 60);
  assert.equal(prod1.discount, '60% off');
  assert.equal(prod1.url, 'https://www.thelasthunt.com/p/patagonia-pat-58096');

  const multiColorHit = {
    objectID: 'TNF-NF0A3XEO',
    name: "1996 Retro Nuptse Jacket - Women's",
    slug: 'the-north-face-tnf-nf0a3xeo',
    discounted_percent: [52, 62],
    original_price: { CAD: { centAmount: 45999 } },
    price: { CAD: { centAmount: [17479, 22079] } },
    image_url: 'https://s3.amazonaws.com/default.jpg',
    thumbnails: [
      {
        color_name: 'Khaki Stone',
        image_url: 'https://s3.amazonaws.com/khaki.jpg',
        price: { CAD: { centAmount: [22079] } },
        discounted_percent: [52]
      },
      {
        color_name: 'Cosmo Pink',
        image_url: 'https://s3.amazonaws.com/pink.jpg',
        price: { CAD: { centAmount: [17479] } },
        discounted_percent: [62]
      }
    ],
    attributes: { brand_name: 'The North Face', size_1: ['XL', 'XXL'], gender: ['Women'] }
  };

  const prod2 = WebScraper.extractDiscountProduct(multiColorHit, 'The North Face Products', 60);
  assert.equal(prod2.name, "1996 Retro Nuptse Jacket - Women's - Cosmo Pink");
  assert.equal(prod2.discounted_price, 174.79);
  assert.equal(prod2.original_price, 459.99);
  assert.equal(prod2.discount_pct, 62);
  assert.equal(prod2.image_url, 'https://s3.amazonaws.com/pink.jpg');

  const belowHit = { ...plainHit, discounted_percent: [55] };
  assert.equal(WebScraper.extractDiscountProduct(belowHit, 'Patagonia Products', 60), null);
});

test('Discount60Monitor 首次运行写入基线并推送，无变化跳过，变化后对比并推送飞书卡片', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlh-d60-'));
  const snapshotPath = path.join(tmpDir, 'tlh_60off.json');

  try {
    let mockRun = 1;
    const fakeScraper = {
      async scrapeDiscountProducts(urlInfo) {
        if (urlInfo.name.startsWith('Patagonia')) {
          return [{
            id: 'PAT-1',
            brand: 'Patagonia',
            monitor_name: urlInfo.name,
            name: 'Patagonia Jacket',
            type: 'men',
            original_price: 200,
            discounted_price: 80,
            currency: 'CAD',
            discount_pct: 60,
            discount: '60% off',
            sizes: ['M'],
            url: 'https://www.thelasthunt.com/p/pat-1',
            image_url: 'https://img/1.jpg'
          }];
        }
        if (mockRun <= 2) {
          return [{
            id: 'ICE-1',
            brand: 'icebreaker',
            monitor_name: urlInfo.name,
            name: 'Icebreaker Tee',
            type: 'women',
            original_price: 100,
            discounted_price: 35,
            currency: 'CAD',
            discount_pct: 65,
            discount: '65% off',
            sizes: ['S'],
            url: 'https://www.thelasthunt.com/p/ice-1',
            image_url: 'https://img/2.jpg'
          }];
        }
        return [
          {
            id: 'ICE-1',
            brand: 'icebreaker',
            monitor_name: urlInfo.name,
            name: 'Icebreaker Tee',
            type: 'women',
            original_price: 100,
            discounted_price: 35,
            currency: 'CAD',
            discount_pct: 65,
            discount: '65% off',
            sizes: ['S'],
            url: 'https://www.thelasthunt.com/p/ice-1',
            image_url: 'https://img/2.jpg'
          },
          {
            id: 'ICE-2',
            brand: 'icebreaker',
            monitor_name: urlInfo.name,
            name: 'Icebreaker Hoodie',
            type: 'men',
            original_price: 250,
            discounted_price: 90,
            currency: 'CAD',
            discount_pct: 64,
            discount: '64% off',
            sizes: ['L'],
            url: 'https://www.thelasthunt.com/p/ice-2',
            image_url: 'https://img/3.jpg'
          }
        ];
      }
    };

    const sentPayloads = [];
    const notifier = new FeishuNotifier('https://example.invalid/hook');
    notifier.sendDiscount60Notification = async summary => {
      sentPayloads.push(notifier.formatDiscount60Card(summary));
      return true;
    };

    const config = {
      discount60_file: snapshotPath,
      monitoring_urls: [
        { name: 'Patagonia Products', url: 'https://www.thelasthunt.com/c/patagonia' },
        { name: 'Icebreaker Products', url: 'https://www.thelasthunt.com/c/icebreaker' },
        { name: 'Icebreaker&Patagonia50%', url: 'https://www.thelasthunt.com/c/all?discounted_percent=50%3A' }
      ]
    };

    const monitor = new Discount60Monitor(config, { scraper: fakeScraper, notifier });

    // 第 1 次：初始快照
    const r1 = await monitor.runCheck();
    assert.equal(r1.changed, true);
    assert.equal(r1.notified, true);
    assert.equal(r1.totalCount, 2);
    assert.equal(sentPayloads.length, 1);

    // 第 2 次：无变化不推送
    mockRun = 2;
    const r2 = await monitor.runCheck();
    assert.equal(r2.changed, false);
    assert.equal(r2.notified, false);
    assert.equal(sentPayloads.length, 1);

    // 第 3 次：Icebreaker 新增 1 件
    mockRun = 3;
    const r3 = await monitor.runCheck();
    assert.equal(r3.changed, true);
    assert.equal(r3.notified, true);
    assert.equal(r3.prevTotal, 2);
    assert.equal(r3.totalCount, 3);
    assert.equal(r3.totalDesc, '+1');
    assert.equal(sentPayloads.length, 2);

    const card = sentPayloads[1].card;
    assert.equal(card.header.title.content, 'TLH 60%+ 产品数量变化通知');
    assert.equal(card.header.template, 'indigo');
    assert.equal(card.header.text_tag_list[0].text.content, 'TLH 60%+');
    const md = card.body.elements[0].content;
    assert.match(md, /\*\*Patagonia\*\*：1 -> 1 <font color='grey'>\(0\)<\/font>/);
    assert.match(md, /\*\*Icebreaker\*\*：1 -> 2 <font color='green'>\(\+1\)<\/font>/);
    assert.match(md, /\*\*总计\*\*：2 -> 3 <font color='green'>\(\+1\)<\/font>/);
    assert.equal(
      card.body.elements[2].behaviors[0].default_url,
      'https://discount.dreamforme.cloud/?source=tlh60#products'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('formatChangeDesc 处理数量相等时的上下架和变价情况', () => {
  const prev = [{ id: 'A', discounted_price: 40 }, { id: 'B', discounted_price: 50 }];
  const swapped = [{ id: 'A', discounted_price: 40 }, { id: 'C', discounted_price: 50 }];
  const repriced = [{ id: 'A', discounted_price: 35 }, { id: 'B', discounted_price: 50 }];

  assert.equal(formatChangeDesc(prev, swapped), '上新 1 / 下架 1');
  assert.equal(formatChangeDesc(prev, repriced), '价格或信息更新');
  assert.equal(formatChangeDesc(prev, prev), '0');
});
