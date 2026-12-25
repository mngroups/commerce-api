/** The monexa-auth role of a shop owner, looked up by name in the org's roles. */
export const OWNER_ROLE_NAME = "Pemilik Toko";

export const isOwner = (roles: readonly { name: string }[]): boolean =>
  roles.some((role) => role.name === OWNER_ROLE_NAME);
