import type { LoaderFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
};

export default function Status() {
  return (
    <s-page heading="Status">
      <s-section>
        <s-paragraph>Typesense Search is installed.</s-paragraph>
      </s-section>
    </s-page>
  );
}
