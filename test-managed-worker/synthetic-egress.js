// Local network boundary for native-fetch regression tests. Never forwards requests.
export default {
  async fetch(request) {
    const url=new URL(request.url)
    if(url.origin==='https://oauth2.googleapis.com'&&url.pathname==='/token'&&request.method==='POST') {
      const form=new URLSearchParams(new TextDecoder().decode(await request.arrayBuffer()))
      if(form.get('grant_type')==='refresh_token'&&form.get('refresh_token')==='synthetic-refresh')
        return Response.json({access_token:'synthetic-native-access',token_type:'Bearer',expires_in:3600})
    }
    if(url.origin==='https://gmail.googleapis.com'&&request.headers.get('authorization')==='Bearer synthetic-native-access') {
      if(url.pathname==='/gmail/v1/users/me/watch'&&request.method==='POST')
        return Response.json({historyId:'300',expiration:String(Date.now()+7*86400000)})
      if(url.pathname==='/gmail/v1/users/me/messages'&&request.method==='GET')
        return Response.json({messages:[]})
    }
    return new Response('external_network_disabled',{status:503})
  },
}
