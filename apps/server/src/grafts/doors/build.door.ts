import { Inject, Injectable, Scope } from '@nestjs/common';
import { INQUIRER } from '@nestjs/core';
import { customBuilders, type CustomBuildHandler } from '../../docker/custom-builder';
import { bindGraft, type DoorMeta } from './door';

@Injectable({ scope: Scope.TRANSIENT })
export class BuildDoorV1 {
  static readonly meta: DoorMeta = {
    name: 'build',
    version: 1,
    status: 'stable',
    capability: 'build'
  };

  private readonly graftId: string;

  constructor(@Inject(INQUIRER) parent: unknown) {
    this.graftId = bindGraft(parent, BuildDoorV1.meta).id;
  }

  registerBuilder(handler: CustomBuildHandler): () => void {
    return customBuilders.register(this.graftId, handler);
  }
}
