# Custom Builder

## PrepareRequest contract

The cache repository is shared and the service holds project-wide push credentials, so the service must keep registry credentials out of `RUN` steps, like stock `sidecarPush`.
