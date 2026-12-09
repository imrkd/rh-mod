# The image every rh-mod test runs in. It holds its own runtimes, package
# managers and harness binaries, so a test never reaches the developer's.
FROM node:22.13.1-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates python3 python3-venv build-essential tini zip unzip procps \
    && rm -rf /var/lib/apt/lists/*

# Tools live in /opt/tools, apart from node. The tests build a PATH from node's own
# directory and expect to find only node, npm and corepack there.
ENV NPM_CONFIG_UPDATE_NOTIFIER=false PATH=/opt/tools/bin:$PATH
RUN mkdir -p /opt/tools/bin

# Package managers the worktree tests install with. The base image carries yarn 1.
RUN npm install -g --prefix /opt/tools pnpm@12.18.0 bun@1.3.11 \
    && rm /usr/local/bin/yarn /usr/local/bin/yarnpkg && ln -s /opt/yarn-v*/bin/yarn /opt/tools/bin/yarn
COPY --from=ghcr.io/astral-sh/uv:0.6.14 /uv /opt/tools/bin/uv

# Harness binaries. Versions follow the ones the suites were written against.
ARG CLAUDE_VERSION=2.1.337
ARG CODEX_VERSION=0.172.0
ARG OPENCODE_VERSION=2.3.0
RUN npm install -g --prefix /opt/tools @anthropic-ai/claude-code@${CLAUDE_VERSION} @openai/codex@${CODEX_VERSION}
# OpenCode 2 is published as a release archive, not on npm.
RUN apt-get update && apt-get install -y --no-install-recommends curl ripgrep && rm -rf /var/lib/apt/lists/* \
    && arch=$(dpkg --print-architecture | sed 's/amd64/x64/') \
    && curl -fsSL https://github.com/anomalyco/opencode/releases/download/v${OPENCODE_VERSION}/opencode-linux-${arch}.tar.gz \
       | tar -xz -C /opt/tools/bin && chmod 755 /opt/tools/bin/opencode
# Antigravity is published as a versioned archive with a checksum per platform.
ARG AGY_RELEASE=1.5.25-4542227695927296
RUN case $(dpkg --print-architecture) in \
      arm64) dir=linux-arm file=cli_linux_arm64.tar.gz sum=dc0b974affde9623b159eec34d72fd48f0d220538a7fa60c68ff78615e65b732a3e02069f0c46c3c7d25493a19f9a6da6fe60dd71d35dc3eb1dc5718b747d446 ;; \
      amd64) dir=linux-x64 file=cli_linux_x64.tar.gz sum=b14aeb6be86ba4111ed327e18c6b7b624bb17d34dbf9d72b9e3abb77af7caf1108a45fe6f480764f1e95adeb684bc4112642bc0ce4d5a7637a6eef74edf85e0a ;; \
    esac \
    && curl -fsSL -o /tmp/agy.tar.gz https://storage.googleapis.com/antigravity-public/antigravity-cli/${AGY_RELEASE}/${dir}/${file} \
    && echo "${sum}  /tmp/agy.tar.gz" | sha512sum -c - \
    && mkdir /tmp/agy && tar -xzf /tmp/agy.tar.gz -C /tmp/agy && ls -la /tmp/agy \
    && install -m 755 /tmp/agy/antigravity /opt/tools/bin/agy && rm -rf /tmp/agy /tmp/agy.tar.gz

# The project's own development dependencies, built for Linux.
WORKDIR /deps
COPY package.json package-lock.json ./
RUN npm ci && chmod -R a+rX /deps
RUN npm install --no-save --package-lock=false typescript@5.9.3 @types/node@22.19.0

RUN useradd --create-home --shell /bin/bash tester && mkdir /work /out && chown tester:tester /work /out
COPY tests/container/enter.sh /usr/local/bin/enter
RUN chmod 755 /usr/local/bin/enter
USER tester
ENV HOME=/home/tester RH_MOD_TEST_CONTAINER=1 CI=1
RUN git config --global user.name "rh-mod tests" && git config --global user.email tests@rh-mod.invalid \
    && git config --global init.defaultBranch main
WORKDIR /work
ENTRYPOINT ["tini", "--", "enter"]
