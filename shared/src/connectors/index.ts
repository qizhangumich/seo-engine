import { registerConnector } from './registry';
import { gscConnector, ga4Connector, pagespeedConnector } from './google';
import { eventCalendarConnector, crmManualConnector, ownerInputConnector, competitorPagesConnector, syntheticConnector } from './basic';
import { siteCrawlerConnector } from '../agents/technical';

/** Built-in connectors. A new source registers here (or from a project module) without dashboard changes. */
export function registerBuiltInConnectors() {
  for (const c of [siteCrawlerConnector, gscConnector, ga4Connector, pagespeedConnector, eventCalendarConnector, crmManualConnector, ownerInputConnector, competitorPagesConnector, syntheticConnector]) {
    registerConnector(c);
  }
}
export { registerConnector, listConnectors, getConnector, syncConnectorRegistry } from './registry';
