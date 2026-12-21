// Shared fixture: an approved script proposal that writes three files (design §3.4 example).
import type { ApprovalRequest } from '../approvalService';

export const TC_OLD = `schemaVersion: 1\nid: TC-DEMO-LOGIN-001\ntitle: Login works\nmodule: login\nplatforms: [web]\nsteps:\n  - action: Open login\n    expected: Form shown\npriority: P1\nstatus: approved\n`;
export const TC_NEW = TC_OLD.replace('status: approved', 'status: automated').concat('scriptRefs: [tests/web/login.spec.ts]\n');
export const PROPOSAL_OLD = JSON.stringify({ schemaVersion: 1, id: 'p-7', type: 'script', jobId: 'job-3', createdAt: '2026-12-21T10:00:00Z', files: ['login.spec.ts'], contentHash: 'a'.repeat(64), status: 'pending-approval' }, null, 2) + '\n';
export const PROPOSAL_NEW = PROPOSAL_OLD.replace('pending-approval', 'approved');
export const SPEC = "import { test, expect } from '@qawb/fixtures';\ntest('login works', async ({ page }) => {\n  await page.goto('/login');\n  await expect(page.getByRole('form')).toBeVisible();\n});\n";

export const FILES = {
  spec: 'tests/web/login.spec.ts',
  testCase: 'test-cases/TC-DEMO-LOGIN-001.yaml',
  proposal: 'proposals/script/p-7/proposal.json',
};

export function approvalFixture(hash: (t: string) => string): { request: ApprovalRequest } {
  return {
    request: {
      approvalId: 'ap-1',
      itemType: 'script',
      itemId: 'p-7',
      contentHash: 'a'.repeat(64),
      decision: 'approved',
      by: 'AR01',
      files: [
        { to: FILES.spec, text: SPEC, expectedHash: null },
        { to: FILES.testCase, text: TC_NEW, expectedHash: hash(TC_OLD) },
        { to: FILES.proposal, text: PROPOSAL_NEW, expectedHash: hash(PROPOSAL_OLD) },
      ],
    },
  };
}
