import {
  analyzeActionLog,
  formatInsightsText,
  type AnalyzeActionLogOptions,
} from '../mcp/action-insights';

export interface InsightsCliOptions extends AnalyzeActionLogOptions {
  json?: boolean;
  write?: (text: string) => void | Promise<void>;
}

function writeStdoutFlushed(text: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    process.stdout.write(text, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

export async function runInsights(options: InsightsCliOptions = {}): Promise<number> {
  const write = options.write ?? writeStdoutFlushed;
  const report = await analyzeActionLog({
    dir: options.dir,
    days: options.days,
    now: options.now,
    registry: options.registry,
    createReadStream: options.createReadStream,
    maxActionSteps: options.maxActionSteps,
    onMetrics: options.onMetrics,
  });

  if (options.json) {
    await write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    await write(`${formatInsightsText(report)}\n`);
  }
  return 0;
}
