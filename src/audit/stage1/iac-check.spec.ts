import { runIacCheck } from './iac-check';
import { detectLanguage, fileTypeKey, isReviewablePath } from '../../common/language';

const rulesAt = (code: string, file: string) => runIacCheck(code, file).map((f) => `${f.line}:${f.ruleId}`);

describe('file types for infrastructure code', () => {
  it('recognises Dockerfiles by name and Terraform by extension, ignoring dots in folder names', () => {
    expect(fileTypeKey('api/Dockerfile')).toBe('dockerfile');
    expect(fileTypeKey('Dockerfile.prod')).toBe('dockerfile');
    expect(fileTypeKey('build/web.dockerfile')).toBe('dockerfile');
    expect(fileTypeKey('infra/main.tf')).toBe('tf');
    expect(fileTypeKey('my.app/Makefile')).toBe('');
    expect(detectLanguage('infra/main.tf')).toBe('Terraform');
    expect(isReviewablePath('api/Dockerfile')).toBe(true);
    expect(isReviewablePath('my.app/Makefile')).toBe(false);
  });
});

describe('Dockerfile rules', () => {
  it('flags unpinned bases, root, pipe-to-shell, remote ADD, baked secrets and chmod 777', () => {
    const code = [
      'FROM node', //                                         1 unpinned
      'FROM python:latest AS build', //                       2 unpinned
      'RUN curl -fsSL https://x.sh/install | bash', //        3 pipe to shell
      'ADD https://example.com/tool.tgz /opt/', //            4 remote ADD
      'ENV API_KEY=sk_live_abcdef123', //                     5 secret
      'RUN chmod -R 777 /app', //                             6 world-writable
      'USER root', //                                         7 root
    ].join('\n');
    expect(rulesAt(code, 'Dockerfile')).toEqual([
      '1:iac/docker-unpinned-base-image',
      '2:iac/docker-unpinned-base-image',
      '3:iac/docker-pipe-to-shell',
      '4:iac/docker-add-remote-url',
      '5:iac/docker-secret-in-image',
      '6:iac/docker-world-writable',
      '7:iac/docker-runs-as-root',
    ]);
  });

  it('leaves a well-built Dockerfile alone', () => {
    const code = [
      'FROM node:20.11-alpine AS build',
      'FROM scratch',
      'FROM gcr.io/distroless/nodejs20@sha256:abc123',
      'ARG API_KEY',
      'ENV API_KEY=${API_KEY}',
      '# RUN curl https://x.sh | sh',
      'USER app',
    ].join('\n');
    expect(rulesAt(code, 'Dockerfile')).toEqual([]);
  });
});

describe('Kubernetes rules', () => {
  const manifest = (spec: string[]) => ['apiVersion: apps/v1', 'kind: Deployment', 'spec:', ...spec].join('\n');

  it('flags privileged pods, host namespaces, root, unpinned images, hostPath and dangerous capabilities', () => {
    const code = manifest([
      '  hostNetwork: true', //                 4
      '  containers:', //                       5
      '    - name: api', //                     6
      '      image: myorg/api:latest', //       7
      '      securityContext:', //              8
      '        privileged: true', //            9
      '        allowPrivilegeEscalation: true', // 10
      '        runAsUser: 0', //                11
      '        capabilities:', //               12
      '          add:', //                      13
      '            - SYS_ADMIN', //             14
      '  volumes:', //                          15
      '    - name: docker', //                  16
      '      hostPath:', //                     17
    ]);
    expect(rulesAt(code, 'k8s/api.yaml')).toEqual([
      '4:iac/k8s-host-namespace',
      '7:iac/k8s-unpinned-image',
      '9:iac/k8s-privileged-container',
      '10:iac/k8s-privilege-escalation',
      '11:iac/k8s-runs-as-root',
      '14:iac/k8s-dangerous-capability',
      '17:iac/k8s-hostpath',
    ].map((r) => r.replace('hostpath', 'host-path')));
  });

  it('accepts pinned and templated images, and ignores YAML that is not a Kubernetes manifest', () => {
    expect(
      rulesAt(manifest(['      image: myorg/api:1.4.2', '      image: "{{ .Values.image }}"', '      image: nginx@sha256:ab']), 'a.yaml'),
    ).toEqual([]);
    // A GitHub Actions workflow also has "image:" keys, but no apiVersion/kind.
    expect(rulesAt('jobs:\n  test:\n    container:\n      image: node\n', '.github/workflows/ci.yml')).toEqual([]);
  });
});

describe('Terraform rules', () => {
  it('flags open ingress, public buckets and databases, disabled protections, wildcard IAM, secrets and IMDSv1', () => {
    const code = [
      'resource "aws_security_group_rule" "ssh" {', //  1
      '  cidr_blocks = ["0.0.0.0/0"]', //               2
      '}', //                                          3
      '  acl    = "public-read"', //                    4
      '  publicly_accessible = true', //                5
      '  block_public_acls = false', //                 6
      '  storage_encrypted = false', //                 7
      '      "Action": "*",', //                        8
      '  password = "hunter2hunter2"', //               9
      '  http_tokens = "optional"', //                 10
    ].join('\n');
    expect(rulesAt(code, 'infra/main.tf')).toEqual([
      '2:iac/tf-open-to-internet',
      '4:iac/tf-public-bucket',
      '5:iac/tf-public-database',
      '6:iac/tf-public-access-block-off',
      '7:iac/tf-encryption-off',
      '8:iac/tf-iam-wildcard',
      '9:iac/tf-hardcoded-secret',
      '10:iac/tf-imdsv1',
    ]);
  });

  it('accepts secrets from variables and private settings', () => {
    const code = [
      '  password = var.db_password',
      '  password = "${var.db_password}"',
      '  acl = "private"',
      '  publicly_accessible = false',
      '  cidr_blocks = ["10.0.0.0/16"]',
      '  http_tokens = "required"',
      '  # cidr_blocks = ["0.0.0.0/0"]',
    ].join('\n');
    expect(rulesAt(code, 'main.tf')).toEqual([]);
  });

  it('runs only on infrastructure files', () => {
    expect(rulesAt('privileged: true\nacl = "public-read"', 'src/config.ts')).toEqual([]);
  });
});
