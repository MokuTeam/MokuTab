// The first import of the background worker: see closed-tabs.ts.
import { installClosedTabs } from './closed-tabs';
import { withoutTurnPages } from './turn-history';

installClosedTabs(withoutTurnPages);
