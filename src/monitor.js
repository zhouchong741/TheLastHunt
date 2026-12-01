const WebScraper = require('./scraper');
const DataStorage = require('./storage');
const FeishuNotifier = require('./notifier');
const { Discount60Monitor } = require('./discount60');
const logger = require('./logger');

class MonitorManager {
  constructor(config) {
    this.config = config;
    this.scraper = new WebScraper(config);
    this.storage = new DataStorage(config.data_directory);
    this.notifier = new FeishuNotifier(process.env.FEISHU_WEBHOOK || config.feishu_webhook);
    this.discount60Monitor = new Discount60Monitor(config, {
      scraper: this.scraper,
      notifier: this.notifier
    });
    this.isMonitoring = false;
    this.monitoringTasks = new Map();
  }

  async monitorUrl(urlInfo) {
    const { url, name } = urlInfo;
    const startTime = Date.now();

    try {
      logger.info(`Starting monitoring for: ${name} (${url})`);

      // 获取当前产品数量
      const currentCount = await this.scraper.scrapeProductCount(
        urlInfo, // 传递完整的urlInfo对象
        this.config.max_retries,
        this.config.retry_delay_seconds * 1000
      );

      // 获取之前的数据
      const previousData = await this.storage.loadData(urlInfo);
      const previousCount = previousData ? previousData.product_count : 0;

      // 保存新数据
      const newData = await this.storage.saveData(urlInfo, currentCount);

      // 检查是否有变化或首次运行
      if (!previousData || currentCount !== previousCount) {
        if (!previousData) {
          logger.info(`Initial data collected for ${name}: ${currentCount} products. Sending initial notification.`);
        } else {
          const diff = currentCount - previousCount;
          const diffStr = diff > 0 ? `+${diff}` : `${diff}`;
          logger.info(`Product count changed for ${name}: 变化: ${previousCount} -> ${currentCount} (${diffStr})`);
        }

        // 发送通知
        const notificationData = {
          url,
          name,
          oldCount: previousCount, // will be 0 on first run
          newCount: currentCount,
          timestamp: newData.timestamp
        };

        await this.notifier.sendNotification(notificationData);
      } else {
        logger.info(`No change detected for ${name}: ${currentCount} products`);
      }

      const duration = Date.now() - startTime;
      logger.info(`Completed monitoring for ${name} in ${duration}ms`);

      return {
        success: true,
        url,
        name,
        previousCount,
        currentCount,
        changed: currentCount !== previousCount,
        duration
      };

    } catch (error) {
      const duration = Date.now() - startTime;
      logger.error(`Error monitoring ${name} (${url}): ${error.message}`);

      // 发送错误通知
      await this.notifier.sendErrorNotification(url, error);

      return {
        success: false,
        url,
        name,
        error: error.message,
        duration
      };
    }
  }

  async monitorAllUrls() {
    logger.info('Starting monitoring cycle for all URLs');
    const results = [];

    // 并行监控所有URL
    const promises = this.config.monitoring_urls.map(urlInfo =>
      this.monitorUrl(urlInfo)
    );

    const monitorResults = await Promise.allSettled(promises);

    for (const result of monitorResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value);
      } else {
        logger.error(`Monitoring task failed: ${result.reason}`);
        results.push({
          success: false,
          error: result.reason.message
        });
      }
    }

    const successCount = results.filter(r => r.success).length;
    const totalCount = results.length;

    logger.info(`Monitoring cycle completed: ${successCount}/${totalCount} URLs monitored successfully`);
    return results;
  }

  startMonitoring() {
    if (this.isMonitoring) {
      logger.warn('Monitoring is already running');
      return;
    }

    this.isMonitoring = true;
    logger.info('Starting continuous monitoring');

    // 立即执行一次监控
    this.monitorAllUrls();

    // 设置定时监控
    const intervalMs = this.config.monitoring_interval_minutes * 60 * 1000;
    const intervalId = setInterval(async () => {
      if (this.isMonitoring) {
        await this.monitorAllUrls();
      } else {
        clearInterval(intervalId);
      }
    }, intervalMs);

    this.monitoringTasks.set('main', intervalId);

    logger.info(`Monitoring started with ${this.config.monitoring_interval_minutes} minute intervals`);
  }

  stopMonitoring() {
    this.isMonitoring = false;

    // 清除所有定时任务
    for (const [taskName, intervalId] of this.monitoringTasks) {
      clearInterval(intervalId);
      logger.info(`Stopped monitoring task: ${taskName}`);
    }

    this.monitoringTasks.clear();
    logger.info('All monitoring stopped');
  }

  async manualRefresh() {
    logger.info('Executing manual refresh');
    return await this.monitorAllUrls();
  }

  async monitorDiscount60() {
    try {
      logger.info('Starting TLH 60%+ discount summary check');
      return await this.discount60Monitor.runCheck();
    } catch (error) {
      logger.error(`TLH 60%+ discount check failed: ${error.message}`);
      return {
        success: false,
        error: error.message
      };
    }
  }

  async testNotification() {
    logger.info('Testing notification system');
    return await this.notifier.sendTestNotification();
  }

  getStatus() {
    return {
      isMonitoring: this.isMonitoring,
      monitoringUrls: this.config.monitoring_urls.length,
      intervalMinutes: this.config.monitoring_interval_minutes,
      activeTasks: this.monitoringTasks.size
    };
  }
}

module.exports = MonitorManager;
