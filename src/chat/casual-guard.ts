export const shouldUseCasualRouting = (
  isCasual: boolean,
  historyLength: number,
): boolean => {
  return isCasual && historyLength === 0;
};
