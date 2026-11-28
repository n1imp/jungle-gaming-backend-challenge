import "reflect-metadata";
import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";

@Module({})
export class BootstrapModule {}

export function createApplicationContext() {
  return NestFactory.createApplicationContext(BootstrapModule, { logger: false, abortOnError: false });
}
