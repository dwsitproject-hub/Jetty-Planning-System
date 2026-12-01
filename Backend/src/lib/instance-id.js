/**
 * Identifies this process among the nodes sharing one database.
 * Unique per start, even when a container restarts with the same hostname and pid.
 */
import os from 'os';
import crypto from 'crypto';

export const INSTANCE_ID =
  process.env.JPS_INSTANCE_ID?.trim() ||
  `${os.hostname()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
