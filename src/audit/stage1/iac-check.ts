import { PatternFinding } from './types';
import { fileTypeKey } from '../../common/language';

type Rule = Omit<PatternFinding, 'line'> & { pattern: RegExp; unless?: RegExp };

/**
 * Infrastructure-as-code rules: Dockerfiles, Kubernetes manifests and
 * Terraform. Line-level and deliberately narrow: each one is a setting that
 * is almost always a real exposure when it ships (a public bucket, a
 * privileged container, a secret baked into an image), so they're worth a
 * finding without the AI. Free, and limited to the changed lines in a PR
 * review like every other Stage 1 check.
 */
const DOCKERFILE: Rule[] = [
  {
    pattern: /^\s*FROM\s+(?:--platform=\S+\s+)?([^\s:@$]+)(?::latest)?(\s+AS\s+\S+)?\s*$/i,
    unless: /^\s*FROM\s+(?:--platform=\S+\s+)?scratch\b/i,
    ruleId: 'iac/docker-unpinned-base-image',
    title: 'Base image not pinned to a version',
    message:
      'Without a tag (or with :latest) the image can change under you between builds, bringing in breaking changes or vulnerabilities nobody reviewed. Pin a version tag, or a digest (@sha256:…) for reproducible builds.',
    severity: 'warning',
  },
  {
    pattern: /^\s*USER\s+(root|0)(:\S+)?\s*$/i,
    ruleId: 'iac/docker-runs-as-root',
    title: 'Container runs as root',
    message:
      'If the app is compromised, the attacker gets root inside the container, which makes escaping it much easier. Create a user and switch to it (USER app) after installing packages.',
    severity: 'warning',
  },
  {
    pattern: /\b(curl|wget)\b[^|#\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/,
    ruleId: 'iac/docker-pipe-to-shell',
    title: 'Script downloaded and run without checking it',
    message:
      'Piping a download straight into a shell runs whatever the server returns at build time, with no checksum. Download the file, verify its checksum, then run it.',
    severity: 'error',
  },
  {
    pattern: /^\s*ADD\s+https?:\/\//i,
    ruleId: 'iac/docker-add-remote-url',
    title: 'ADD fetches a remote file with no integrity check',
    message:
      'ADD with a URL downloads whatever is there at build time. Use curl or wget with a checksum check, or ADD --checksum=sha256:… on BuildKit.',
    severity: 'warning',
  },
  {
    pattern: /^\s*(ENV|ARG)\s+\w*(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)\w*\s*[= ]\s*["']?[^\s"'$][^\s"']{3,}/i,
    ruleId: 'iac/docker-secret-in-image',
    title: 'Secret baked into the image',
    message:
      'ENV and ARG values are stored in the image layers, so anyone who can pull the image can read them. Pass secrets at runtime (environment or a secrets manager), or use a BuildKit secret mount (RUN --mount=type=secret).',
    severity: 'error',
  },
  {
    pattern: /\bchmod\s+(-R\s+)?0?777\b/,
    ruleId: 'iac/docker-world-writable',
    title: 'Files made writable by everyone',
    message: 'chmod 777 lets any process in the container change these files. Grant only the access the app needs.',
    severity: 'warning',
  },
];

const KUBERNETES: Rule[] = [
  {
    pattern: /^\s*privileged:\s*true\b/,
    ruleId: 'iac/k8s-privileged-container',
    title: 'Privileged container',
    message:
      'A privileged container has almost full access to the node: a compromise of this pod is a compromise of the machine. Remove privileged: true and grant only the specific capabilities needed.',
    severity: 'error',
  },
  {
    pattern: /^\s*allowPrivilegeEscalation:\s*true\b/,
    ruleId: 'iac/k8s-privilege-escalation',
    title: 'Container allowed to gain more privileges',
    message: 'Set allowPrivilegeEscalation: false so a process in the container can’t gain more rights than it started with.',
    severity: 'warning',
  },
  {
    pattern: /^\s*host(Network|PID|IPC):\s*true\b/,
    ruleId: 'iac/k8s-host-namespace',
    title: 'Pod shares the node’s network or processes',
    message:
      'hostNetwork, hostPID and hostIPC remove the isolation between this pod and the node, so it can see other workloads’ traffic or processes. Remove them unless this is a node-level agent that truly needs them.',
    severity: 'error',
  },
  {
    pattern: /^\s*runAsUser:\s*0\b|^\s*runAsNonRoot:\s*false\b/,
    ruleId: 'iac/k8s-runs-as-root',
    title: 'Container runs as root',
    message: 'Run as a non-root user (runAsNonRoot: true and a non-zero runAsUser) so a compromise doesn’t start with root.',
    severity: 'warning',
  },
  {
    pattern: /^\s*-?\s*image:\s*["']?[^\s"'@]+?(:latest)?["']?\s*$/,
    unless: /^\s*-?\s*image:\s*["']?[^\s"'@]+:(?!latest\b)[^\s"'/]+["']?\s*$|\{\{/,
    ruleId: 'iac/k8s-unpinned-image',
    title: 'Image not pinned to a version',
    message:
      'Without a tag (or with :latest) each rollout can pull a different image, so what runs isn’t what was tested. Pin a version tag or a digest.',
    severity: 'warning',
  },
  {
    pattern: /^\s*-?\s*hostPath:\s*$/,
    ruleId: 'iac/k8s-host-path',
    title: 'Pod mounts a folder from the node',
    message:
      'A hostPath volume gives the pod direct access to the node’s file system. Use a persistent volume, ConfigMap or Secret instead, or mount it read-only if it must stay.',
    severity: 'warning',
  },
  {
    pattern: /^\s*-\s*["']?(SYS_ADMIN|ALL|NET_ADMIN|SYS_PTRACE)["']?\s*$/,
    ruleId: 'iac/k8s-dangerous-capability',
    title: 'Container given a powerful Linux capability',
    message:
      'SYS_ADMIN, NET_ADMIN, SYS_PTRACE and ALL are close to root on the node. Drop them (capabilities: drop: [ALL]) and add back only what the app needs.',
    severity: 'error',
  },
];

const TERRAFORM: Rule[] = [
  {
    pattern: /["'](0\.0\.0\.0\/0|::\/0)["']/,
    ruleId: 'iac/tf-open-to-internet',
    title: 'Open to the whole internet',
    message:
      '0.0.0.0/0 (or ::/0) lets any address reach this resource. Limit it to the addresses that need access, such as your load balancer or office range, especially for SSH (22), RDP (3389) and databases.',
    severity: 'warning',
  },
  {
    pattern: /^\s*acl\s*=\s*["']public-read(-write)?["']/,
    ruleId: 'iac/tf-public-bucket',
    title: 'Storage bucket readable by anyone',
    message:
      'A public-read ACL lets anyone on the internet list and download the bucket’s files. Keep it private and serve public files through a CDN with an origin access control.',
    severity: 'error',
  },
  {
    pattern: /^\s*publicly_accessible\s*=\s*true\b/,
    ruleId: 'iac/tf-public-database',
    title: 'Database reachable from the internet',
    message: 'publicly_accessible = true gives the database a public address. Keep it in a private subnet and connect through the app or a bastion.',
    severity: 'error',
  },
  {
    pattern: /^\s*(block_public_acls|block_public_policy|ignore_public_acls|restrict_public_buckets)\s*=\s*false\b/,
    ruleId: 'iac/tf-public-access-block-off',
    title: 'Public access protection turned off',
    message: 'S3 Block Public Access is the safety net against accidentally public buckets. Leave these settings true.',
    severity: 'warning',
  },
  {
    pattern: /^\s*(storage_)?encrypted\s*=\s*false\b|^\s*enable_encryption\s*=\s*false\b/,
    ruleId: 'iac/tf-encryption-off',
    title: 'Encryption at rest turned off',
    message: 'Data on this disk or database isn’t encrypted. Set it to true; it’s free on most providers and many compliance frameworks require it.',
    severity: 'warning',
  },
  {
    pattern: /["']Action["']\s*:\s*["']\*["']|^\s*actions\s*=\s*\[\s*["']\*["']\s*\]/,
    ruleId: 'iac/tf-iam-wildcard',
    title: 'IAM policy allows every action',
    message: 'Action "*" grants every permission on the resource. List only the actions this role needs (least privilege).',
    severity: 'error',
  },
  {
    pattern: /^\s*(password|master_password|admin_password|secret_key|access_key|client_secret)\s*=\s*["'][^"'$]{4,}["']/,
    ruleId: 'iac/tf-hardcoded-secret',
    title: 'Secret written in the Terraform code',
    message:
      'The value is in the repository and in the Terraform state. Use a variable marked sensitive, fed from a secrets manager (for example aws_secretsmanager_secret_version or Vault).',
    severity: 'error',
  },
  {
    pattern: /^\s*http_tokens\s*=\s*["']optional["']/,
    ruleId: 'iac/tf-imdsv1',
    title: 'Instance metadata allows the older, unprotected version',
    message:
      'With IMDSv1 allowed, a server-side request forgery bug can read the instance’s cloud credentials. Set http_tokens = "required".',
    severity: 'warning',
  },
];

const K8S_MANIFEST = /^\s*apiVersion:\s*\S+[\s\S]*?^\s*kind:\s*\S+|^\s*kind:\s*\S+[\s\S]*?^\s*apiVersion:\s*\S+/m;

function rulesFor(code: string, filename: string): Rule[] {
  const type = fileTypeKey(filename);
  if (type === 'dockerfile') return DOCKERFILE;
  if (type === 'tf') return TERRAFORM;
  if ((type === 'yml' || type === 'yaml') && K8S_MANIFEST.test(code)) return KUBERNETES;
  return [];
}

export function runIacCheck(code: string, filename: string): PatternFinding[] {
  const rules = rulesFor(code, filename);
  if (!rules.length) return [];
  const findings: PatternFinding[] = [];
  code.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return; // comments in all three formats
    for (const { pattern, unless, ...rule } of rules) {
      if (pattern.test(line) && !unless?.test(line)) findings.push({ ...rule, line: i + 1 });
    }
  });
  return findings;
}
