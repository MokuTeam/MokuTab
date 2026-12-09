import {
  analyzeActionLog,
  formatInsightsText,
  type AnalyzeActionLogOptions,
} from '../mcp/action-insights';

export interface InsightsCliOptions extends AnalyzeActionLogOptions {
  json?: boolean;
  write?: (text: string) => void;
}

export async function runInsights(options: InsightsCliOptions = {}): Promise<number> {
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const report = await analyzeActionLog({
    dir: options.dir,
    days: options.days,
    now: options.now,
    registry: options.registry,
  });

  if (options.json) {
    write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    write(`${formatInsightsText(report)}\n`);
  }
  return 0;
}
