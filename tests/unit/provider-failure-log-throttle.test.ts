import { afterEach, describe, expect, it } from 'vitest';
import {
  _takeProviderFailureLogSlot,
  _resetProviderFailureLogState,
} from '@/lib/ai/ai-provider';

describe('provider failure log throttling', () => {
  afterEach(() => {
    _resetProviderFailureLogState();
  });

  it('deduplicates identical provider/model failure logs and reports suppressed count', () => {
    const key = 'gemini:gemini-test:rate_limited:429';

    expect(_takeProviderFailureLogSlot(key, 1000)).toEqual({
      shouldLog: true,
      suppressedCount: 0,
    });
    expect(_takeProviderFailureLogSlot(key, 2000)).toEqual({
      shouldLog: false,
      suppressedCount: 1,
    });
    expect(_takeProviderFailureLogSlot(key, 3000)).toEqual({
      shouldLog: false,
      suppressedCount: 2,
    });
    expect(_takeProviderFailureLogSlot(key, 62000)).toEqual({
      shouldLog: true,
      suppressedCount: 2,
    });
  });

  it('keeps separate providers and failure classes independently observable', () => {
    expect(_takeProviderFailureLogSlot('gemini:model:timeout', 1000).shouldLog).toBe(true);
    expect(_takeProviderFailureLogSlot('openai:model:timeout', 1000).shouldLog).toBe(true);
    expect(_takeProviderFailureLogSlot('gemini:model:authentication', 1000).shouldLog).toBe(true);
  });
});
