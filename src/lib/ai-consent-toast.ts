// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — AI Consent Error Toast (client helper)
//
// When an AI action (lead enrichment, deep analysis, website analysis,
// scoring refresh…) is blocked because the CURRENT account has not
// granted AI processing consent, the API returns 403 with the real
// consent message. Users used to see that message with no direct
// action and had to hunt for Privacy Settings — and often granted
// consent on a DIFFERENT account than the one they were using.
//
// This helper shows an actionable toast instead: one click grants
// ai_processing consent for the signed-in account (through the
// canonical /api/gdpr/consent endpoint, with full history + audit
// logging) and retries the failed action.
//
// Usage in a mutation's onError:
//   onError: (error: Error) => {
//     if (handleAiConsentError(error, () => retryMutation())) return;
//     toast.error('Enrichment failed', { description: error.message });
//   }
// ═══════════════════════════════════════════════════════════════════

import { toast } from 'sonner';
import {
  grantAiProcessingConsent,
  isAiConsentErrorMessage,
} from '@/lib/ai/consent-gate';

/**
 * If `error` is an AI-consent block, show an actionable toast with a
 * "Grant & retry" action and return true. Otherwise return false so
 * the caller can fall through to its generic error handling.
 */
export function handleAiConsentError(error: Error, retry: () => void): boolean {
  if (!isAiConsentErrorMessage(error.message)) {
    return false;
  }

  toast.error('AI processing consent required', {
    description:
      'This account has not granted AI processing consent yet. ' +
      'Grant it now to enable enrichment, analysis and pipelines — or manage it any time in Settings → Privacy.',
    duration: 20000,
    action: {
      label: 'Grant & retry',
      onClick: async () => {
        const result = await grantAiProcessingConsent();
        if (result.ok) {
          toast.success('AI processing consent granted. Retrying…');
          retry();
        } else {
          toast.error('Could not grant consent', {
            description: result.error,
          });
        }
      },
    },
  });

  return true;
}
