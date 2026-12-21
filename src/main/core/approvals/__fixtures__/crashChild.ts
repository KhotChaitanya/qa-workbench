// Test helper for approval.test.ts (C-08b): performs a real approval in this process and stops dead at
// the step named in argv, so the test can kill -9 it there. Run through jiti (TypeScript).
// Usage: crashChild.ts <dataRoot> <project> <step: staged | moved:N | applied>
import { FileStore } from '../../fileStore';
import { ApprovalService } from '../approvalService';
import { hashText, ProjectQueue } from '../projectQueue';
import { approvalFixture } from './approvalFixture';

const [root, project, crashAt] = process.argv.slice(-3) as [string, string, string];
const service = new ApprovalService(new ProjectQueue(), () => new FileStore(root), () => undefined, {
  afterStep: async (step) => {
    if (step !== crashAt) return;
    console.log(`AT ${step}`);
    await new Promise(() => undefined); // wait here until killed
  },
});
const f = approvalFixture(hashText);
void service.apply(project, f.request).then((r) => console.log(`DONE ${JSON.stringify(r)}`));
