declare namespace App {
  interface Locals {
    user: import('./lib/auth.ts').AuthenticatedUser | null;
    isCommish: boolean;
  }
}
