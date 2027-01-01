// The first import of the background worker: see closed-tabs.ts.
import { installClosedTabs } from './closed-tabs';
import { hasTurnPages, withoutTurnPages } from './turn-history';

installClosedTabs(withoutTurnPages, hasTurnPages);
