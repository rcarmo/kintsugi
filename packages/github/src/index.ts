import { createGitHubRepository, listGitHubRepositoryOwners } from "./repository-create.ts";
import { discoverGitHubToken, setGitHubToken, clearGitHubToken, type GitHostingProvider } from "@kintsugi/core";
import { validateGitHubToken } from "./auth.ts";
import { gitHubKnownHosts } from "./host-keys.ts";
import { searchGitHubRepositories } from "./repository-search.ts";

export const gitHubProvider: GitHostingProvider = {
  id: "github",
  label: "GitHub",
  gitHost: "github.com",
  gitUsername: "x-access-token",
  tokenEnvVar: "GH_TOKEN",
  tokenEnvAliases: [],
  tokenHosts: ["github.com", "api.github.com"],
  sshKnownHosts: gitHubKnownHosts,
  connectForm: {
    instructionsHtml: `<p>On your own computer, sign in with the <code>workflow</code> scope to allow changes to GitHub Actions workflow files:</p>
    <pre class="settings-command">gh auth login --hostname github.com --scopes workflow</pre>
    <p>Already signed in? Add the scope instead:</p>
    <pre class="settings-command">gh auth refresh --hostname github.com --scopes workflow</pre>
    <p>Run <code>gh auth token --hostname github.com</code> and paste the token into the field below, not into Agent chat. You can use a narrower token if you don’t edit workflows.</p>`,
    tokenPlaceholder: "Paste output from gh auth token",
  },
  credential() {
    const token = discoverGitHubToken();
    return token ? { token } : undefined;
  },
  saveCredential(credential) {
    setGitHubToken(credential.token);
  },
  clearCredential() {
    clearGitHubToken();
  },
  workspaceEnv: () => ({}),
  validateCredential: (credential) => validateGitHubToken(credential.token),
  searchRepositories: (query, credential) => searchGitHubRepositories(query, credential?.token),
  ownerLabel: "Owner",
  listRepositoryOwners: (credential) => listGitHubRepositoryOwners(credential.token),
  createRepository: (input, credential) => createGitHubRepository(input, credential.token),
};
