import type { AuthInfo } from '../lib/context';
import { Layout } from './layout';

/** Full-page error with a way back, so a dead link never strands the user on a bare text page. */
export function ErrorPage({ status, title, message, auth, csrf }: { status: number; title: string; message: string; auth?: AuthInfo | undefined; csrf: string }) {
  return (
    <Layout title={title} csrf={csrf} auth={auth}>
      <section class="card narrow error-page">
        <p class="error-code muted">{status}</p>
        <h1>{title}</h1>
        <p class="muted">{message}</p>
        <p>
          <a class="button" href={auth ? '/tickets' : '/'}>
            {auth ? 'Back to tickets' : 'Go to start page'}
          </a>
        </p>
      </section>
    </Layout>
  );
}
