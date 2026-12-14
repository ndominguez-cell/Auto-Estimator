import { defineCloudflareConfig } from '@opennextjs/cloudflare';

// Every page reads the signed-in workspace, so there is nothing for an
// incremental cache to hold; the default (no cache) config is enough.
export default defineCloudflareConfig();
