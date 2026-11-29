import { Module } from '@nestjs/common';
import { BuilderWiring } from './wiring.service';

@Module({ providers: [BuilderWiring] })
export default class CustomBuilderModule {}
