import { z } from 'zod';

const resource = /^(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/u;

export function isTagSpec(spec: string): boolean { return spec.startsWith('#'); }

export function isValidResourceOrTagSpec(spec: string): boolean {
  return typeof spec === 'string' && resource.test(isTagSpec(spec) ? spec.slice(1) : spec);
}

export function canonicalResourceId(id: string): string {
  if (!resource.test(id)) throw new TypeError('Invalid resource ID: ' + id);
  return id.includes(':') ? id : 'minecraft:' + id;
}

export function shortResourceId(id: string): string {
  return canonicalResourceId(id).replace(/^minecraft:/u, '');
}

export function canonicalTagId(tag: string): string {
  return '#' + canonicalResourceId(isTagSpec(tag) ? tag.slice(1) : tag);
}

export function resourceNamespace(id: string): string {
  return canonicalResourceId(isTagSpec(id) ? id.slice(1) : id).split(':')[0];
}

export const resourceIdSchema = z.string().regex(resource);
export const resourceSpecSchema = z.string().regex(/^#?(?:[a-z0-9_.-]+:)?[a-z0-9_./-]+$/u, 'Invalid resource or tag');
export const tagIdSchema = resourceSpecSchema.refine(isTagSpec, 'Expected #tag');
