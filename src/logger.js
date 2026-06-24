/**
 * logger.js
 * 结构化日志记录器 (winston)。每个模块都直接导入此记录器。
 * 字段：timestamp、level、market (如果提供)、message、...meta
 */
import winston from 'winston';
import { LOG_LEVEL } from './config.js';

const { combine, timestamp, colorize, printf, json } = winston.format;

const consoleFormat = printf(({ level, message, timestamp: ts, market, ...meta }) => {
  const mkt = market ? ` [${market}]` : '';
  const extra = Object.keys(meta).length ? ' ' + JSON.stringify(meta) : '';
  return `${ts} ${level}${mkt}: ${message}${extra}`;
});

const logger = winston.createLogger({
  level: LOG_LEVEL,
  format: combine(timestamp({ format: 'HH:mm:ss.SSS' }), json()),
  transports: [
    new winston.transports.Console({
      format: combine(timestamp({ format: 'HH:mm:ss.SSS' }), colorize(), consoleFormat),
    }),
    new winston.transports.File({
      filename: 'bot.log',
      format: combine(timestamp(), json()),
      maxsize: 10 * 1024 * 1024, // 10 MB
      maxFiles: 5,
      tailable: true,
    }),
  ],
});

export default logger;

/**
 * 返回一个子日志记录器，该记录器会自动在每一行日志中包含市场的 slug。
 */
export function marketLogger(slug) {
  return logger.child({ market: slug });
}
