const fs = require('fs');
const path = require('path');
const MonitorManager = require('./monitor');
const logger = require('./logger');

async function manualRefresh() {
  try {
    logger.info('🔄 Executing manual refresh...');

    // 加载配置
    const configPath = path.join(__dirname, '../config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));

    // 创建监控管理器
    const monitorManager = new MonitorManager(config);

    // 执行手动刷新
    const results = await monitorManager.manualRefresh();
    const d60Result = await monitorManager.monitorDiscount60();

    // 显示结果
    console.log('\n' + '='.repeat(60));
    console.log('🔄 MANUAL REFRESH RESULTS');
    console.log('='.repeat(60));

    results.forEach((result, index) => {
      console.log(`\n${index + 1}. ${result.name || 'Unknown'}`);
      console.log(`   URL: ${result.url}`);
      console.log(`   Status: ${result.success ? '✅ Success' : '❌ Failed'}`);

      if (result.success) {
        const diff = result.currentCount - result.previousCount;
        const diffStr = diff > 0 ? `+${diff}` : `${diff}`;
        console.log(`   变化: ${result.previousCount} -> ${result.currentCount} (${diffStr})`);
        console.log(`   Duration: ${result.duration}ms`);
      } else {
        console.log(`   Error: ${result.error}`);
      }
    });

    const successCount = results.filter(r => r.success).length;
    const totalCount = results.length;
    const changedCount = results.filter(r => r.success && r.changed).length;

    console.log('\n' + '='.repeat(60));
    console.log('📊 SUMMARY');
    console.log('='.repeat(60));
    console.log(`Total URLs: ${totalCount}`);
    console.log(`Successful: ${successCount}`);
    console.log(`Failed: ${totalCount - successCount}`);
    console.log(`Changed: ${changedCount}`);
    console.log('='.repeat(60));

    console.log('\n' + '-'.repeat(60));
    console.log('🏷️ TLH 60%+ DISCOUNT SUMMARY');
    console.log('-'.repeat(60));
    if (d60Result && d60Result.success) {
      if (d60Result.skipped) {
        console.log('TLH 60%+: skipped (no eligible brand monitors)');
      } else {
        for (const brand of d60Result.brands || []) {
          const prevStr = brand.prevCount != null ? `${brand.prevCount} -> ` : '';
          console.log(`${brand.name}: ${prevStr}${brand.count} (${brand.desc})`);
        }
        const prevTotalStr = d60Result.prevTotal != null ? `${d60Result.prevTotal} -> ` : '';
        console.log(`Total 60%+: ${prevTotalStr}${d60Result.totalCount} (${d60Result.totalDesc})`);
        console.log(`TLH 60%+ Link: ${d60Result.viewUrl}`);
        console.log(`TLH 60%+ Changed: ${d60Result.changed ? 'Yes' : 'No'} (Duration: ${d60Result.duration}ms)`);
      }
    } else {
      console.log(`TLH 60%+ Error: ${d60Result ? d60Result.error : 'Unknown error'}`);
    }
    console.log('-'.repeat(60));

    logger.info(`Manual refresh completed: ${successCount}/${totalCount} URLs refreshed successfully`);

  } catch (error) {
    logger.error(`Manual refresh failed: ${error.message}`);
    console.error('❌ Manual refresh failed:', error.message);
    process.exit(1);
  }
}

// 执行手动刷新
if (require.main === module) {
  manualRefresh();
}

module.exports = { manualRefresh };