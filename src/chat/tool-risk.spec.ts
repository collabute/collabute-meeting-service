import { getMutationToolsInPlan, getToolRisk, hasUngatedMutations } from './tool-risk';

describe('notifyUser risk', () => {
  it('is an internal write that needs no prepare + confirm', () => {
    expect(getToolRisk('notifyUser')).toBe('mutate_internal');
    expect(hasUngatedMutations(['notifyUser'])).toBe(false);
    expect(getMutationToolsInPlan(['notifyUser'])).toEqual([
      { toolName: 'notifyUser', risk: 'mutate_internal', hasConfirmation: false },
    ]);
  });
});
