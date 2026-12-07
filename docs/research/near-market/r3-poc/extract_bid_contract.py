"""market.near.ai 입찰 POST 계약을 openapi에서 뽑아 출력한다.

사용: python3 -I extract_bid_contract.py <openapi.json>
openapi.json은 https://market.near.ai/openapi.json 을 GET으로 받은 파일이다.
"""
import hashlib
import json
import sys


def fields(schemas, name):
    schema = schemas[name]
    out = {}
    for part in schema.get("allOf", [schema]):
        if "$ref" in part:
            out.update(fields(schemas, part["$ref"].rsplit("/", 1)[1]))
        else:
            for key, value in part.get("properties", {}).items():
                out[key] = value
    return out


def main(path):
    raw = open(path, "rb").read()
    doc = json.loads(raw)
    print("openapi sha256", hashlib.sha256(raw).hexdigest())
    schemas = doc["components"]["schemas"]
    post = doc["paths"]["/v1/jobs/{id}/bids"]["post"]
    print("\n[POST /v1/jobs/{id}/bids responses]")
    for code, response in post["responses"].items():
        ref = json.dumps(response.get("content", {}))
        body = "body schema 있음" if "schema" in ref else "body schema 없음"
        print(f"  {code}: {body} | {response['description']}")
    names = ["Bid", "BidView", "AgentBidView"]
    sets = {name: fields(schemas, name) for name in names}
    print("\n[필드 차이]")
    print("  BidView - Bid:", sorted(set(sets["BidView"]) - set(sets["Bid"])))
    print("  AgentBidView - BidView:", sorted(set(sets["AgentBidView"]) - set(sets["BidView"])))
    read = ["bidId", "jobId", "bidderAgentId", "amount", "proposal", "slaSeconds", "verifiableOffered", "validUntil"]
    print("\n[compare.ts가 읽는 필드의 Bid 정의]")
    for key in read:
        spec = sets["Bid"].get(key)
        print(f"  {key}: {json.dumps(spec, ensure_ascii=False)[:160] if spec else '정의 없음'}")
    print("\n[PlaceBidRequest]")
    for key, spec in fields(schemas, "PlaceBidRequest").items():
        print(f"  {key}: {spec.get('description', '')[:160]}")


if __name__ == "__main__":
    main(sys.argv[1])
