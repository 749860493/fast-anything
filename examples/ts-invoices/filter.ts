export function allowedAccounts(accounts: readonly number[], allowed: readonly number[]) {
  return accounts.filter(id => allowed.includes(id));
}
